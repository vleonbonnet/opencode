import { describe, expect } from "bun:test"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { Session } from "@opencode/core/session"
import { Effect, Layer, Logger } from "effect"
import { testEffect } from "../lib/effect"
import { confirmed, createSession, eventually, makeProvider, stack, turn } from "./lib/session-cache"

// What the prompt cache logs, so a dropped block or a short cache read explains itself afterwards.
const logged: Array<{ readonly level: string; readonly message: string; readonly fields: Record<string, unknown> }> = []
const capture = Logger.make(({ logLevel, message }) => {
  const [text, fields] = Array.isArray(message) ? message : [message]
  if (typeof text !== "string" || !/thinking|diverges/.test(text)) return
  logged.push({ level: logLevel, message: text, fields: (fields ?? {}) as Record<string, unknown> })
})

const provider = makeProvider()
const logs = Logger.layer([capture])
const it = testEffect(Layer.provideMerge(stack(provider), logs))

const run = (sessionID: Session.ID, text: string, metadata?: Record<string, unknown>) =>
  Effect.gen(function* () {
    const session = yield* Session.Service
    yield* session.prompt({ sessionID, text, resume: false, ...(metadata ? { metadata } : {}) })
    return yield* session.resume(sessionID).pipe(Effect.exit)
  })

/** Change the session's system prompt from the next request on, as an instruction or agent change would. */
const systemChange = (sessionID: Session.ID) =>
  Effect.gen(function* () {
    const hooks = yield* PluginHooks.Service
    const state = { changed: false }
    yield* hooks.register("session", "context", (event) =>
      Effect.sync(() => {
        if (!state.changed || event.sessionID !== sessionID || !event.system[0]) return
        event.system[0] = { ...event.system[0], text: event.system[0].text + "\nThe system prompt changed." }
      }),
    )
    return state
  })

const entries = (sessionID: Session.ID, message: string) =>
  logged.filter((entry) => entry.message === message && entry.fields.sessionID === sessionID)

describe("prompt cache logs", () => {
  it.effect("a consented drop names its reason and the unit that changed", () =>
    Effect.gen(function* () {
      const sessionID = Session.ID.make("ses_logs_consent")
      yield* createSession(sessionID)
      const change = yield* systemChange(sessionID)

      provider.reply(turn({ thinking: { text: "reasoning one", signature: "sig-log-1" }, text: "answer one" }))
      yield* run(sessionID, "first", { thinkingLoss: "ask" })
      yield* confirmed(sessionID, 1)
      // A next turn extends the previous request: nothing diverges.
      provider.reply(turn({ text: "answer two" }))
      yield* run(sessionID, "second", { thinkingLoss: "ask" })
      yield* confirmed(sessionID, 2)
      expect(entries(sessionID, "prompt diverges from the session's previous request")).toEqual([])

      change.changed = true
      provider.reply(turn({ text: "answer three" }))
      yield* run(sessionID, "third", { thinkingLoss: "accept" })
      yield* confirmed(sessionID, 3)

      expect(entries(sessionID, "stale thinking dropped with consent")).toEqual([
        {
          level: "Warn",
          message: "stale thinking dropped with consent",
          fields: {
            sessionID,
            stale: 1,
            converted: 1,
            reason: "the system prompt changed",
            unit: "system[0]",
          },
        },
      ])
      const [diverged] = entries(sessionID, "prompt diverges from the session's previous request")
      expect(diverged?.level).toBe("Info")
      expect(diverged?.fields).toMatchObject({ sessionID, unit: "system[0]", previousUnit: "system[0]" })
      expect(typeof diverged?.fields.sincePreviousMs).toBe("number")
      // No prompt text reaches the log.
      expect(JSON.stringify(diverged?.fields)).not.toContain("The system prompt changed")
    }),
  )

  it.effect("a block the provider dropped names the units it reported", () =>
    Effect.gen(function* () {
      const sessionID = Session.ID.make("ses_logs_provider")
      yield* createSession(sessionID)
      const change = yield* systemChange(sessionID)

      provider.reply(turn({ thinking: { text: "reasoning x", signature: "sig-log-x" }, text: "answer x" }))
      yield* run(sessionID, "first")
      yield* confirmed(sessionID, 1)

      change.changed = true
      provider.reply(
        turn({
          text: "answer y",
          transformations: [
            { type: "thinking_dropped", path: "messages.1.content.0", reason: "prefix_binding_mismatch" },
          ],
        }),
      )
      yield* run(sessionID, "second")
      const [entry] = yield* eventually(
        Effect.sync(() => {
          const found = entries(sessionID, "stale thinking dropped by the provider")
          return found.length > 0 ? found : undefined
        }),
        "the provider drop log",
      )
      expect(entry).toMatchObject({
        level: "Warn",
        fields: { sessionID, dropped: 1, units: ["messages.1.content.0"] },
      })
      expect((entry.fields.reasons as string[]).length).toBe(1)
    }),
  )
})
