import { OpenCode } from "@opencode/client"
import { Service } from "@opencode/client/service"
import { Plugin } from "@opencode/plugin"
import { openDashboard } from "./open"
import { DashboardRpc, type DashboardStatus } from "./rpc"
import { distAsset, startDashboard } from "./server"

async function probeDashboard(url: URL, projectID: string, directory: string) {
  try {
    const response = await fetch(new URL("api/projects?identity=1", url), {
      headers: { "X-Dashboard-Request": "1" }, redirect: "error", signal: AbortSignal.timeout(500),
    })
    const size = Number(response.headers.get("content-length"))
    if (response.status !== 200 || !response.headers.get("content-type")?.startsWith("application/json") ||
        !(size > 0 && size <= 1_048_576) || response.headers.has("content-encoding")) {
      await response.body?.cancel()
      return
    }
    const data = await response.json()
    if (data?.current !== projectID || data.directory !== directory || !Array.isArray(data.projects)) return
    const page = await fetch(new URL("stats", url), { redirect: "error", signal: AbortSignal.timeout(500) })
    await page.body?.cancel()
    if (page.status === 200 || page.status === 503) return { url, ready: page.ok }
  } catch {
    // An unrelated or unresponsive listener is not a reusable dashboard.
  }
}

export default Plugin.define({
  id: "local.usage-dashboard",
  async setup(context) {
    const port = context.options.port ?? 7331
    if (typeof port !== "number") throw new Error("Dashboard port must be a number")
    const { project, directory } = context.location
    // Stable candidates let independent plugin processes rediscover the same fallback.
    const hash = new Bun.CryptoHasher("sha256").update(JSON.stringify([project.id, directory, port])).digest("hex")
    const fallback = 20000 + parseInt(hash.slice(0, 8), 16) % 20000
    const candidates = port === 0 ? [0] : [port, fallback, fallback + 1, 0]
    const intended = new URL(`http://127.0.0.1:${port}/`)
    let server: ReturnType<typeof startDashboard> | undefined
    let sharedUrl: URL | undefined
    let disposed = false

    function start(port: number) {
      return startDashboard({
        port,
        directory,
        projectID: project.id,
        async connect() {
          // Discovery only: never start, stop, or replace the user's OpenCode service.
          const endpoint = await Service.discover({ version: (version) => version.startsWith("2.") })
          return endpoint ? OpenCode.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) }) : undefined
        },
      })
    }

    function probe(candidate: number) {
      return probeDashboard(new URL(`http://127.0.0.1:${candidate}/`), project.id, directory)
    }

    async function resolveServer(): Promise<{ url: URL; ready?: boolean } | undefined> {
      if (disposed) return
      if (server) return { url: server.url }
      if (sharedUrl) {
        const shared = await probeDashboard(sharedUrl, project.id, directory)
        if (disposed) return
        if (shared) return shared
        sharedUrl = undefined
      }
      // A fallback may still be serving this project after the preferred port becomes free.
      if (port) {
        const matches = await Promise.all(candidates.filter(Boolean).map(probe))
        if (disposed) return
        const shared = matches.find(Boolean)
        if (shared) {
          sharedUrl = shared.url
          return shared
        }
      }
      for (const candidate of candidates) {
        if (disposed) return
        try {
          server ??= start(candidate)
          return { url: server.url }
        } catch (error) {
          if (!addressInUse(error)) throw error
          if (!candidate) continue
          // Another instance may have started between discovery and binding.
          const shared = await probe(candidate)
          if (shared && !disposed) {
            sharedUrl = shared.url
            return shared
          }
        }
      }
    }

    function cleanup() {
      disposed = true
      return server?.stop(true)
    }

    async function status(): Promise<DashboardStatus> {
      const base = await resolveServer()
      const url = new URL("stats", base?.url ?? intended).href
      if (!base) return {
        url,
        ready: false,
        error: {
          code: "portInUse",
          message: `포트 ${port}을(를) 다른 프로세스가 사용 중입니다. options.port를 바꾸거나 해당 프로세스를 종료한 뒤 플러그인을 다시 로드해 주세요.`,
        },
      }
      if (!(base.ready ?? await Bun.file(distAsset("index.html")).exists())) return {
        url,
        ready: false,
        error: { code: "missingBuild", message: "대시보드 파일이 없습니다. OpenCode에서 /reload를 실행하거나 @createone999/opencode-usage-webui를 재설치해 주세요." },
      }
      return { url, ready: true }
    }

    const base = await resolveServer()
    try {
      await context.command.transform((editor) => {
        editor.add({
          name: "usage-dashboard",
          description: "사용량 대시보드를 기본 브라우저로 엽니다",
          async execute() {
            const current = await status()
            if (current.error && current.error.code !== "missingBuild") throw new Error(current.error.message)
            const failure = await openDashboard(current.url)
            if (failure) throw new Error(`브라우저를 열지 못했습니다 (${failure}). ${current.url}`)
          },
        })
      })
      // The host disposes RPC registrations together with the plugin.
      await context.rpc.register(DashboardRpc, { info: status })
    } catch (error) {
      await cleanup()
      throw error
    }

    if (base) console.info(`[usage-dashboard] ${base.url}stats · ${base.url}sessions`)
    else console.error(`[usage-dashboard] 포트 ${port}을(를) 사용할 수 없습니다. options.port를 바꾸거나 프로젝트 디렉터리에서 상태를 확인해 주세요.`)
    return cleanup
  },
})

function addressInUse(error: unknown) {
  return typeof error === "object" && error !== null && (
    ("code" in error && error.code === "EADDRINUSE") ||
    (error instanceof Error && /address already in use|EADDRINUSE/i.test(error.message))
  )
}
