import { afterEach, describe, expect, spyOn, test } from "bun:test"
import plugin from "../index"
import type { DashboardStatus } from "../rpc"

type Command = { name: string; description?: string; execute: () => Promise<void> }
type SetupContext = Parameters<typeof plugin.setup>[0]

function harness(port: unknown, failCommand = false, failRpc = false, project = "current-project", directory = "D:/project") {
  const commands: Command[] = []
  let definition: unknown
  let status: (() => Promise<DashboardStatus>) | undefined
  const context = {
    options: { port },
    location: { directory, project: { id: project } },
    command: {
      async transform(callback: (editor: { add(definition: Command): void }) => void) {
        if (failCommand) throw new Error("registration failed")
        callback({ add: (definition) => commands.push(definition) })
        return { dispose: async () => {} }
      },
    },
    rpc: {
      async register(value: unknown, handlers: { info: () => Promise<DashboardStatus> }) {
        if (failRpc) throw new Error("RPC registration failed")
        definition = value
        status = handlers.info
        return { dispose: async () => {}, events: { emit: async () => {} } }
      },
    },
  }
  return {
    commands,
    definition: () => definition,
    readStatus: async () => {
      if (!status) throw new Error("RPC status was not registered")
      return status()
    },
    setup: (entry = plugin) => entry.setup(context as unknown as SetupContext),
  }
}

describe("plugin entrypoint", () => {
  const cleanups: (() => Promise<void> | void)[] = []
  afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup() })

  test("registers the command and RPC with the actual server URL", async () => {
    const app = harness(0)
    const cleanup = await app.setup()
    if (cleanup) cleanups.push(cleanup)

    expect(app.commands).toHaveLength(1)
    expect(app.commands[0]).toMatchObject({ name: "usage-dashboard" })
    expect(app.commands[0]!.description).toBeString()
    expect(app.definition()).toMatchObject({
      id: "local.usage-dashboard",
      methods: { info: { input: { additionalProperties: false }, output: { additionalProperties: false, required: ["url", "ready"] } } },
    })

    const status = await app.readStatus()
    expect(status.ready).toBe(true)
    expect(status.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/stats$/)
    expect((await fetch(status.url)).status).toBe(200)

    const bundled = (await import(new URL("../dist/index.js", import.meta.url).href)).default as typeof plugin
    const builtCleanup = await bundled.setup({ ...({ options: { port: 0 }, location: { directory: "D:/project", project: { id: "current-project" } }, command: { transform: async () => ({ dispose: async () => {} }) }, rpc: { register: async (_value: unknown, handlers: { info: () => Promise<DashboardStatus> }) => { expect((await (await fetch((await handlers.info()).url)).text())).toContain('id="root"'); return { dispose: async () => {}, events: { emit: async () => {} } } } } }) } as unknown as SetupContext)
    if (builtCleanup) cleanups.push(builtCleanup)
  })

  test("uses a free port and reuses it when another service occupies the preferred port", async () => {
    const occupied = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("occupied") })
    try {
      const app = harness(occupied.port)
      const cleanup = await app.setup()
      if (cleanup) cleanups.push(cleanup)

      expect(app.commands[0]?.name).toBe("usage-dashboard")
      const status = await app.readStatus()
      expect(status.ready).toBe(true)
      expect(status.url).not.toBe(`http://127.0.0.1:${occupied.port}/stats`)
      const second = harness(occupied.port)
      const bundled = (await import(new URL("../dist/index.js", import.meta.url).href)).default as typeof plugin
      const release = await second.setup(bundled)
      try { expect(await second.readStatus()).toEqual(status) } finally { await release?.() }
      expect((await fetch(status.url)).status).toBe(200)
      expect(await (await fetch(occupied.url)).text()).toBe("occupied")
    } finally {
      await occupied.stop(true)
    }
  })

  for (const peer of ["existing", "new"]) {
    test(`${peer} instance reuses the fallback after the preferred port becomes free`, async () => {
      const occupied = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("busy") })
      const owner = harness(occupied.port)
      const app = harness(occupied.port)
      try {
        const stop = await owner.setup()
        if (stop) cleanups.push(stop)
        const status = await owner.readStatus()
        if (peer === "new") await occupied.stop(true)
        const release = await app.setup()
        if (release) cleanups.push(release)
        if (peer === "existing") await occupied.stop(true)
        expect(await app.readStatus()).toEqual(status)
      } finally { await occupied.stop(true) }
    })
  }

  test("concurrent instances share one fallback", async () => {
    const occupied = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("busy") })
    try {
      const apps = [harness(occupied.port), harness(occupied.port)]
      await Promise.all(apps.map(async app => {
        const stop = await app.setup()
        if (stop) cleanups.push(stop)
      }))
      expect(await apps[0]!.readStatus()).toEqual(await apps[1]!.readStatus())
    } finally { await occupied.stop(true) }
  })

  test("reuses only the same project and directory and recovers when its owner stops", async () => {
    const owner = harness(0)
    const stop = await owner.setup()
    const status = await owner.readStatus()
    const port = Number(new URL(status.url).port)
    const same = harness(port)
    const other = harness(port, false, false, "other-project")
    try {
      const worktree = harness(port, false, false, "current-project", "D:/worktree")
      for (const app of [same, other, worktree]) {
        const release = await app.setup()
        if (release) cleanups.push(release)
      }
      expect(await same.readStatus()).toEqual(status)
      expect((await worktree.readStatus()).url).not.toBe(status.url)
      expect((await other.readStatus()).url).not.toBe(status.url)
      expect((await other.readStatus()).ready).toBe(true)
    } finally { await stop?.() }
    expect(await same.readStatus()).toEqual(status)
    expect((await fetch(status.url)).status).toBe(200)
  })

  test("recognizes an older dashboard by its projects response without taking ownership", async () => {
    let ready = true
    const legacy = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      fetch: (request) => new URL(request.url).pathname === "/api/projects" && request.headers.get("x-dashboard-request") === "1"
        ? Response.json({ current: "current-project", directory: "D:/project", projects: [] })
        : new Response("legacy", { status: ready ? 200 : 503 }),
    })
    try {
      const app = harness(legacy.port)
      const cleanup = await app.setup()
      const status = await app.readStatus()
      ready = false
      try { expect((await app.readStatus()).error?.code).toBe("missingBuild") } finally { await cleanup?.() }
      ready = true
      expect(status.url).toBe(`${legacy.url}stats`)
      expect(await (await fetch(status.url)).text()).toBe("legacy")
    } finally { await legacy.stop(true) }
  })

  test("cleanup releases the listener", async () => {
    const app = harness(0)
    const cleanup = await app.setup()
    const port = Number(new URL((await app.readStatus()).url).port)
    await cleanup?.()

    for (const hostname of ["127.0.0.1", "::1"]) {
      const replacement = Bun.serve({ hostname, port, fetch: () => new Response("ok") })
      try { expect(replacement.port).toBe(port) } finally { await replacement.stop(true) }
    }
  })

  test("closes the listener when command registration fails", async () => {
    const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("probe") })
    const port = probe.port!
    await probe.stop(true)

    for (const failCommand of [true, false]) {
      await expect(harness(port, failCommand, !failCommand).setup()).rejects.toThrow("registration failed")
      for (const hostname of ["127.0.0.1", "::1"]) {
        const replacement = Bun.serve({ hostname, port, fetch: () => new Response("ok") })
        try { expect(replacement.port).toBe(port) } finally { await replacement.stop(true) }
      }
    }
  })

  test("opens only on command execution and reports sanitized failures to the client", async () => {
    const spawn = spyOn(Bun, "spawn").mockImplementation(() => ({ exited: Promise.resolve(0) }) as ReturnType<typeof Bun.spawn>)
    try {
      const app = harness(0)
      const cleanup = await app.setup()
      if (cleanup) cleanups.push(cleanup)
      expect(spawn).not.toHaveBeenCalled()
      const { url } = await app.readStatus()
      await app.commands[0]!.execute()
      const executable = process.platform === "win32" ? "rundll32" : process.platform === "darwin" ? "open" : "xdg-open"
      const command = process.platform === "win32" ? [executable, "url.dll,FileProtocolHandler", url] : [executable, url]
      expect(spawn).toHaveBeenCalledWith(command, { stdin: "ignore", stdout: "ignore", stderr: "ignore" })

      spawn.mockImplementation(() => ({ exited: Promise.resolve(1) }) as ReturnType<typeof Bun.spawn>)
      await expect(app.commands[0]!.execute()).rejects.toThrow(url)
      spawn.mockImplementation(() => { throw new Error("Bearer secret-token") })
      const error = await app.commands[0]!.execute().catch((error: Error) => error)
      expect(error).toBeInstanceOf(Error)
      expect(String(error)).toContain(url)
      expect(String(error)).not.toContain("secret-token")
    } finally { spawn.mockRestore() }
  })

  test("reports a missing build and recovers after the build becomes available", async () => {
    const app = harness(0)
    const cleanup = await app.setup()
    if (cleanup) cleanups.push(cleanup)
    const file = spyOn(Bun, "file").mockImplementation(() => ({ exists: async () => false }) as Bun.BunFile)
    try {
      const status = await app.readStatus()
      expect(status.ready).toBe(false)
      expect(status.error?.code).toBe("missingBuild")
      expect(status.error?.message).toContain("@createone999/opencode-usage-webui")
    } finally { file.mockRestore() }
    expect((await app.readStatus()).ready).toBe(true)
  })

  test("rejects invalid port options before registering", async () => {
    const wrongType = harness("7331")
    await expect(wrongType.setup()).rejects.toThrow("Dashboard port must be a number")
    for (const port of [-1, 70000, 1.5]) {
      const app = harness(port)
      await expect(app.setup()).rejects.toThrow()
      expect(app.commands).toHaveLength(0)
      expect(app.definition()).toBeUndefined()
    }
  })
})
