import { createTestRenderer } from "@opentui/core/testing"
import { Effect, FileSystem } from "effect"
import { Global } from "@opencode/util/global"
import type { FormInfo, OpenCodeEvent, SessionMessageInfo } from "@opencode/client"
import type { Config } from "../../../src/config"
import { createEventStream, createFetch, directory, json } from "../../fixture/tui-client"
import { tmpdir } from "../../fixture/fixture"

export const session = {
  id: "ses_fork",
  title: "Fork session",
  projectID: "proj_test",
  location: { directory },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 0, updated: 0 },
}

/** The whole TUI on one session with MESSAGES and pending FORMS, as session-shell-stopped.test.tsx boots it. */
export async function bootSession(input: {
  messages: SessionMessageInfo[]
  forms?: FormInfo[]
  width: number
  height: number
  config?: Config.Info
}) {
  const state = await tmpdir()
  const setup = await createTestRenderer({ width: input.width, height: input.height, kittyKeyboard: true })
  await setup.renderer.setupTerminal()
  setup.renderer.start()
  const events = createEventStream()
  const prefix = `/api/session/${session.id}`
  const calls = createFetch((url, request) => {
    if (url.pathname === "/api/session") return json({ data: [session], cursor: {} })
    if (url.pathname === prefix) return json({ data: session })
    if (url.pathname === `${prefix}/message`) return json({ data: input.messages.toReversed(), cursor: {} })
    if (url.pathname === `${prefix}/form` && request.method === "GET") return json({ data: input.forms ?? [] })
    if (url.pathname === `${prefix}/inbox` || url.pathname === `${prefix}/permission`) return json({ data: [] })
  }, events)
  const server = Bun.serve({ port: 0, idleTimeout: 0, fetch: (request) => calls.fetch(request) })
  const { run } = await import("../../../src/app")
  const task = Effect.runPromise(
    run({
      app: { name: "test", version: "test", channel: "test" },
      server: { endpoint: { url: server.url.toString() } },
      config: {
        get: async () => ({ animations: false, tabs: { enabled: false }, ...input.config }),
        update: async () => ({}),
      },
      packages: { prepare: async () => ({ directory: "" }) },
      args: { sessionID: session.id },
      terminalHandoff: async () => ({ renderer: setup.renderer, mode: "dark", complete: () => {} }),
      log: () => {},
    }).pipe(Effect.provide(Global.layerWith({ state: state.path })), Effect.provide(FileSystem.layerNoop({}))),
  )
  return {
    setup,
    emit: (event: OpenCodeEvent) => events.emit(event),
    async [Symbol.asyncDispose]() {
      try {
        setup.renderer.destroy()
        await task
      } finally {
        await server.stop()
        await state[Symbol.asyncDispose]()
      }
    },
  }
}

/** The index of the first line of FRAME after line AFTER that contains TEXT, or -1. */
export function lineOf(frame: string, text: string, after = -1) {
  return frame.split("\n").findIndex((line, index) => index > after && line.includes(text))
}
