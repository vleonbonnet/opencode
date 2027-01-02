import { expect } from "bun:test"
import { Bus } from "@opencode/core/bus"
import { SessionEvent } from "@opencode/schema/session-event"
import { SessionID } from "@opencode/schema/session-id"
import { SessionMessage } from "@opencode/schema/session-message"
import { Context, Effect, Layer, Schema } from "effect"
import { HttpEffect, HttpRouter, HttpServer } from "effect/http"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { createRoutes } from "../src/routes"

const Frame = Schema.Struct({ type: Schema.String, data: Schema.Unknown })

it.live(
  "the event stream sends what changed in a call's progress only when asked, and refuses what it does not know",
  () =>
    Effect.gen(function* () {
      const root = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-event-stream-")))
      const app = yield* Layer.build(
        createRoutes({
          app: { version: "test-version" },
          database: { path: ":memory:" },
          config: { project: false, directory: root.path },
          models: { fetch: false },
          fs: { filewatcher: false },
          password: "secret",
        }).pipe(Layer.provide(HttpServer.layerServices)),
      )
      const handler = Context.get(app, HttpRouter.HttpRouter).asHttpEffect().pipe(HttpEffect.toWebHandlerWith(app))
      const bus = Context.get(app, Bus.Service)
      const open = (query: string) =>
        Effect.acquireRelease(
          Effect.promise(async () => {
            const response = await handler(
              new Request(`http://opencode.local/api/event${query}`, {
                headers: { authorization: `Basic ${btoa("opencode:secret")}` },
              }),
            )
            const reader = response.body?.pipeThrough(new TextDecoderStream()).getReader()
            const state = { buffer: "" }
            const next = async (): Promise<typeof Frame.Type> => {
              const end = state.buffer.indexOf("\n\n")
              if (end < 0) {
                const chunk = await reader?.read()
                if (!chunk || chunk.done) throw new Error("event stream closed")
                state.buffer += chunk.value
                return next()
              }
              const block = state.buffer.slice(0, end)
              state.buffer = state.buffer.slice(end + 2)
              if (!block.startsWith("data: ")) return next()
              return Schema.decodeUnknownSync(Frame)(JSON.parse(block.slice("data: ".length)))
            }
            // Events of other kinds, such as a catalog's, may come between.
            const progress = async (): Promise<typeof Frame.Type> => {
              const event = await next()
              return event.type.includes("session.tool.progress") ? event : progress()
            }
            return { status: response.status, next, progress, close: () => reader?.cancel() }
          }),
          (stream) => Effect.promise(async () => void (await stream.close()?.catch(() => undefined))),
        )

      const changes = yield* open("?experimental.progress=changes")
      const whole = yield* open("")
      for (const stream of [changes, whole])
        expect((yield* Effect.promise(() => stream.next())).type).toBe("server.connected")

      const call = {
        sessionID: SessionID.make("ses_stream"),
        assistantMessageID: SessionMessage.ID.make("msg_stream"),
        id: "call_stream",
      }
      const [running, done] = ["running", "completed"].map((status) => Object.freeze({ tool: "read", status }))
      const first = { toolCalls: [running, running] }
      const second = { toolCalls: [running, done] }
      yield* bus.publish(SessionEvent.Tool.Progress, { ...call, metadata: first })
      yield* bus.publish(SessionEvent.Tool.Progress, { ...call, metadata: second })

      const progress = { type: "session.tool.progress", data: { ...call, metadata: first } }
      expect(yield* Effect.promise(() => changes.progress())).toEqual(progress)
      expect(yield* Effect.promise(() => changes.progress())).toEqual({
        type: "experimental.session.tool.progress.changed",
        data: { ...call, metadata: {}, lists: { toolCalls: { length: 2, items: [{ index: 1, value: done }] } } },
      })
      expect(yield* Effect.promise(() => whole.progress())).toEqual(progress)
      expect(yield* Effect.promise(() => whole.progress())).toEqual({
        ...progress,
        data: { ...call, metadata: second },
      })

      expect((yield* open("?experimental.progress=all")).status).toBe(400)
      // So a client may ask an older server, which then sends progress whole.
      expect((yield* open("?experimental.later=changes")).status).toBe(200)
    }),
)
