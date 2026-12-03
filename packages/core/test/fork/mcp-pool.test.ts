import { describe, expect } from "bun:test"
import { ConfigMCP } from "@opencode/schema/config/mcp"
import { isRecord } from "@opencode/util/record"
import { Effect, Layer, Logger } from "effect"
import { TestClock } from "effect/testing"
import { testEffect } from "../lib/effect"
import { serve } from "../mcp/fixture/http"
import { DIRECTORIES, remote, until, world, type Place } from "../mcp/harness"

// Fork: a shared MCP connection becomes private only when a connection like a Location's own gets through where the
// shared one failed. After any other failure it stays shared: its Locations keep holding it, and the next start of any
// of them tries again for all of them. Real servers on real sockets.

const it = testEffect(Layer.empty)

const pinned = (url: string, fields: Partial<ConfigMCP.Remote> = {}) =>
  remote(url, { protocol: "2026-07-28", ...fields })

// Gives anything due a chance to run, before asserting that nothing did.
const settle = TestClock.withLive(Effect.sleep("100 millis"))

const status = (place: Place) => place.status("resources")

// The pool messages logged, with their details.
const poolLogs = () => {
  const logs: Array<readonly [string, Record<string, unknown>]> = []
  const logger = Logger.map(Logger.formatStructured, (entry) => {
    if (!Array.isArray(entry.message)) return
    const [message, details] = entry.message
    if (String(message).startsWith("mcp pool ignored")) logs.push([String(message), isRecord(details) ? details : {}])
  })
  return { logs, layer: Logger.layer([logger]) }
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

describe("MCP pool (fork)", () => {
  it.effect("keeps a failed shared connection shared and reconnects all its Locations with one start", () => {
    const captured = poolLogs()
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
      // The shared attempt, then one connection with roots, which shows the refusal isn't about sharing. No Location
      // falls back to a connection of its own, which would probe with roots once per Location.
      expect(probes).toEqual([false, true])
      expect(captured.logs).toEqual([])

      // One Location's start tries the shared connection again, and every Location that holds it connects through it.
      down = false
      yield* locations[0]!.mcp.connect("resources")
      for (const place of locations)
        yield* until("the shared connection", status(place), (status) => status?.status === "connected")
      expect(probes).toEqual([false, true, false])
      expect(server.seen.lists).toBe(1)
      for (const place of locations) expect((yield* place.mcp.tools()).map((tool) => tool.name)).toContain("echo")
    }).pipe(Effect.provide(captured.layer))
  })

  it.effect("connects each Location on its own when only a connection with roots gets through", () => {
    const captured = poolLogs()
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
      expect(captured.logs).toEqual([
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
})
