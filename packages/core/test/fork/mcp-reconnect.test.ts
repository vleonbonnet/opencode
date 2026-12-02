import fs from "node:fs/promises"
import path from "node:path"
import { describe, expect } from "bun:test"
import { ConfigMCP } from "@opencode/schema/config/mcp"
import { McpEvent } from "@opencode/schema/mcp-event"
import { isRecord } from "@opencode/util/record"
import { Effect, Layer, Logger } from "effect"
import { TestClock } from "effect/testing"
import { tmpdirScoped } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"
import { serve } from "../mcp/fixture/http"
import { DIRECTORIES, remote, stdio, until, world, type Place } from "../mcp/harness"

// Fork: MCP connections that failed or closed retry on McpRetry's delays, and a shared connection retries once for
// every Location that holds it. Real servers on real sockets; the test clock decides when each retry is due.

const it = testEffect(Layer.empty)

const pinned = (url: string, fields: Partial<ConfigMCP.Remote> = {}) =>
  remote(url, { protocol: "2026-07-28", ...fields })

// Gives anything due a chance to run, before asserting that nothing did.
const settle = TestClock.withLive(Effect.sleep("100 millis"))

const status = (place: Place) => place.status("resources")

// The connection messages logged, with their details.
const connectionLogs = () => {
  const logs: Array<readonly [string, Record<string, unknown>]> = []
  const logger = Logger.map(Logger.formatStructured, (entry) => {
    if (!Array.isArray(entry.message)) return
    const [message, details] = entry.message
    if (/^mcp (connect|connected|reconnect|connection closed|pool ignored)/.test(String(message)))
      logs.push([String(message), isRecord(details) ? details : {}])
  })
  return {
    count: (message: string) => logs.filter(([logged]) => logged === message).length,
    logs,
    layer: Logger.layer([logger]),
  }
}

// A 2026-07-28 server whose `server/discover` answers an internal error while it is down, as a stdio bridge into a
// busy process does. Each probe records whether it declared roots, which shared connections never do. The first probe
// waits for `first` to settle before it is answered.
const flakyServer = (refuse: (roots: boolean) => boolean, first?: Promise<void>) =>
  Effect.gen(function* () {
    const probes: boolean[] = []
    const server = yield* serve({ era: "modern", resources: false })
    server.intercept(async (_, body) => {
      if (body?.method !== "server/discover") return undefined
      const meta = isRecord(body.params) && isRecord(body.params._meta) ? body.params._meta : undefined
      const capabilities = meta?.["io.modelcontextprotocol/clientCapabilities"]
      const roots = isRecord(capabilities) && capabilities.roots !== undefined
      probes.push(roots)
      if (probes.length === 1) await first
      if (!refuse(roots)) return undefined
      return Response.json({ jsonrpc: "2.0", id: body.id, error: { code: -32603, message: "Internal error" } })
    })
    return { server, probes }
  })

// The pids a local fixture server's processes appended to FILE.
const started = (file: string) =>
  Effect.promise(() => fs.readFile(file, "utf8").catch(() => "")).pipe(
    Effect.map((text) => text.trim().split("\n").filter(Boolean).map(Number)),
  )

describe("MCP connect retries (fork)", () => {
  it.effect("retries a failed connect after 2 s, 10 s, 30 s and 2 min, then every 5 min, until it connects", () => {
    const captured = connectionLogs()
    return Effect.gen(function* () {
      let down = true
      const { server, probes } = yield* flakyServer(() => down)
      const place = yield* (yield* world).open({ servers: { resources: pinned(server.url) } })
      const failed = yield* place.settled("resources")
      expect(failed).toEqual({ status: "failed", error: expect.stringContaining("pinned protocol version") })
      const changes = () => place.published(McpEvent.StatusChanged).length
      const announced = changes()

      for (const [index, wait] of [2_000, 10_000, 30_000, 120_000, 300_000, 300_000].entries()) {
        yield* TestClock.adjust(wait - 1)
        yield* settle
        expect(probes).toHaveLength(index + 1)
        yield* TestClock.adjust(1)
        yield* until(
          "the retry to fail",
          Effect.sync(() => captured.count("mcp reconnect failed")),
          (count) => count === index + 1,
        )
        expect(probes).toHaveLength(index + 2)
      }
      // A retry keeps reporting the failure while it runs, so nothing waits on it and no status change goes out.
      expect(yield* status(place)).toEqual(failed)
      expect(changes()).toBe(announced)

      down = false
      yield* TestClock.adjust("5 minutes")
      yield* until("the retry to connect", status(place), (status) => status?.status === "connected")
      expect((yield* place.mcp.tools()).map((tool) => tool.name)).toContain("echo")
      expect(captured.count("mcp connect failed")).toBe(1)
      expect(captured.logs.filter(([message]) => message === "mcp reconnect failed").map(([, log]) => log)).toEqual(
        ["10s", "30s", "2m", "5m", "5m", "5m"].map((retryIn, index) => ({
          server: "resources",
          retry: index + 1,
          error: expect.stringContaining("pinned protocol version"),
          retryIn,
        })),
      )
      expect(captured.logs.filter(([message]) => message === "mcp reconnected").map(([, log]) => log.retry)).toEqual([
        7,
      ])
      expect(captured.count("mcp connected")).toBe(0)
    }).pipe(Effect.provide(captured.layer))
  })

  it.effect("starts the delays over on a manual connect and stops retrying on disconnect", () =>
    Effect.gen(function* () {
      const { server, probes } = yield* flakyServer(() => true)
      const place = yield* (yield* world).open({ servers: { resources: pinned(server.url) } })
      yield* place.settled("resources")
      yield* TestClock.adjust("2 seconds")
      yield* until(
        "the first retry",
        Effect.sync(() => probes.length),
        (count) => count === 2,
      )

      // The next retry was 10 s away; a manual connect fails again and retries 2 s after that.
      yield* place.mcp.connect("resources")
      expect(probes).toHaveLength(3)
      yield* TestClock.adjust(1_999)
      yield* settle
      expect(probes).toHaveLength(3)
      yield* TestClock.adjust(1)
      yield* until(
        "the retry after the manual connect",
        Effect.sync(() => probes.length),
        (count) => count === 4,
      )

      yield* place.mcp.disconnect("resources")
      expect(yield* status(place)).toEqual({ status: "disabled" })
      yield* TestClock.adjust("1 hour")
      yield* settle
      expect(probes).toHaveLength(4)
    }),
  )

  it.effect("drops the pending retry when the server's config changes", () =>
    Effect.gen(function* () {
      const { server, probes } = yield* flakyServer(() => true)
      const place = yield* (yield* world).open({ servers: { resources: pinned(server.url) } })
      yield* place.settled("resources")
      yield* TestClock.adjust("1 second")
      yield* place.mcp.add("resources", pinned(server.url, { headers: { "x-revision": "2" } }))
      yield* until(
        "the replacement's attempt",
        Effect.sync(() => probes.length),
        (count) => count === 2,
      )
      yield* place.settled("resources")
      // The replaced server's retry was due now; only the new one's, 2 s after its own failure, runs.
      yield* TestClock.adjust("1 second")
      yield* settle
      expect(probes).toHaveLength(2)
      yield* TestClock.adjust("1 second")
      yield* until(
        "the replacement's retry",
        Effect.sync(() => probes.length),
        (count) => count === 3,
      )
    }),
  )

  for (const [oauth, expected] of [
    [{ client_id: "client" }, "needs_auth"],
    [false, "failed"],
  ] as const)
    it.effect(
      `doesn't retry a server that ${expected === "needs_auth" ? "needs a sign-in" : "refuses the credentials"}`,
      () =>
        Effect.gen(function* () {
          let requests = 0
          const server = yield* serve({ era: "modern", resources: false })
          server.intercept((request) => {
            if (new URL(request.url).pathname !== "/") return new Response(null, { status: 404 })
            requests += 1
            return new Response(null, { status: 401 })
          })
          const place = yield* (yield* world).open({ servers: { resources: pinned(server.url, { oauth }) } })
          expect((yield* place.settled("resources")).status).toBe(expected)
          const attempted = requests
          yield* TestClock.adjust("1 hour")
          yield* settle
          expect(requests).toBe(attempted)
        }),
    )

  it.effect("retries a connection that closed on its own, from the first delay each time", () =>
    Effect.gen(function* () {
      const pids = path.join((yield* tmpdirScoped()).path, "pids")
      const place = yield* (yield* world).open({
        servers: { resources: stdio({ era: "modern" }, { pids, protocol: "2026-07-28" }) },
      })
      for (const round of [1, 2]) {
        yield* until("the connection", status(place), (status) => status?.status === "connected")
        process.kill((yield* started(pids)).at(-1)!, "SIGKILL")
        yield* until("the close", status(place), (status) => status?.status === "failed")
        yield* TestClock.adjust(1_999)
        yield* settle
        expect(yield* started(pids)).toHaveLength(round)
        yield* TestClock.adjust(1)
        yield* until("the retry", started(pids), (started) => started.length === round + 1)
      }
      yield* until("the last retry to connect", status(place), (status) => status?.status === "connected")
    }),
  )

  it.effect("retries a failed shared connection once for all its Locations, not once per Location", () => {
    const captured = connectionLogs()
    return Effect.gen(function* () {
      let down = true
      let release = () => {}
      const { server, probes } = yield* flakyServer(() => down, new Promise<void>((resolve) => (release = resolve)))
      const places = yield* world
      const config = pinned(server.url, { pool: true })
      const locations = [
        yield* places.open({ directory: DIRECTORIES[0], servers: { resources: config } }),
        yield* places.open({ directory: DIRECTORIES[1], servers: { resources: config } }),
        yield* places.open({ directory: DIRECTORIES[0], servers: { resources: config } }),
      ]
      // The first probe is held, so the Locations booting meanwhile join its attempt.
      yield* until(
        "the first probe",
        Effect.sync(() => probes.length),
        (count) => count === 1,
      )
      yield* settle
      release()
      for (const place of locations) expect((yield* place.settled("resources")).status).toBe("failed")
      // Each shared attempt, then one connection with roots, which shows the refusal isn't about sharing. No
      // Location falls back to a connection of its own, which would probe with roots once per Location.
      const paired = () => probes.length % 2 === 0 && probes.every((roots, index) => roots === (index % 2 === 1))
      expect(paired()).toBe(true)
      expect(captured.count("mcp pool ignored: server refused the shared connection")).toBe(0)

      // However many Locations hold it, the shared connection makes one retry.
      const before = probes.length
      yield* TestClock.adjust("2 seconds")
      yield* until(
        "the shared retry to fail",
        Effect.sync(() => captured.count("mcp reconnect failed")),
        (count) => count === 1,
      )
      expect(probes).toHaveLength(before + 2)
      expect(paired()).toBe(true)
      for (const place of locations) expect((yield* status(place))?.status).toBe("failed")

      down = false
      yield* TestClock.adjust("10 seconds")
      for (const place of locations)
        yield* until("the shared retry to connect", status(place), (status) => status?.status === "connected")
      expect(probes).toHaveLength(before + 3)
      // One connection lists the tools for every Location.
      expect(server.seen.lists).toBe(1)
      expect(captured.count("mcp reconnect failed")).toBe(1)
      expect(captured.count("mcp reconnected")).toBe(1)
      expect(captured.count("mcp connected")).toBe(0)
      yield* TestClock.adjust("1 hour")
      yield* settle
      expect(probes).toHaveLength(before + 3)
    }).pipe(Effect.provide(captured.layer))
  })

  it.effect("connects each Location on its own when only a connection with roots gets through", () => {
    const captured = connectionLogs()
    return Effect.gen(function* () {
      const { server, probes } = yield* flakyServer((roots) => !roots)
      const places = yield* world
      const config = pinned(server.url, { pool: true })
      const locations = [
        yield* places.open({ directory: DIRECTORIES[0], servers: { resources: config } }),
        yield* places.open({ directory: DIRECTORIES[1], servers: { resources: config } }),
      ]
      for (const place of locations) expect(yield* place.settled("resources")).toEqual({ status: "connected" })
      // The shared attempt and the check with roots, then each Location's own connection.
      expect(probes).toEqual([false, true, true, true])
      expect(server.seen.lists).toBe(3)
      expect(captured.logs.filter(([message]) => message.startsWith("mcp pool ignored"))).toEqual([
        [
          "mcp pool ignored: server refused the shared connection",
          expect.objectContaining({ server: "resources", error: expect.stringContaining("pinned protocol version") }),
        ],
      ])
      yield* TestClock.adjust("1 hour")
      yield* settle
      expect(probes).toHaveLength(4)
    }).pipe(Effect.provide(captured.layer))
  })

  it.effect("retries a shared connection that closed for all its Locations at once", () => {
    const captured = connectionLogs()
    return Effect.gen(function* () {
      const pids = path.join((yield* tmpdirScoped()).path, "pids")
      const places = yield* world
      const config = stdio({ era: "modern" }, { pids, protocol: "2026-07-28", pool: true, cwd: DIRECTORIES[0] })
      const locations = [
        yield* places.open({ directory: DIRECTORIES[0], servers: { resources: config } }),
        yield* places.open({ directory: DIRECTORIES[1], servers: { resources: config } }),
      ]
      for (const place of locations) expect(yield* place.settled("resources")).toEqual({ status: "connected" })
      expect(yield* started(pids)).toHaveLength(1)

      process.kill((yield* started(pids))[0]!, "SIGKILL")
      for (const place of locations) yield* until("the close", status(place), (status) => status?.status === "failed")
      yield* TestClock.adjust("2 seconds")
      for (const place of locations)
        yield* until("the retry to connect", status(place), (status) => status?.status === "connected")
      expect(yield* started(pids)).toHaveLength(2)
      expect(captured.count("mcp connection closed")).toBe(1)
      expect(captured.count("mcp reconnected")).toBe(1)
    }).pipe(Effect.provide(captured.layer))
  })
})
