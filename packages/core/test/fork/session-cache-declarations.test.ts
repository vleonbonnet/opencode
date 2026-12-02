import { describe, expect } from "bun:test"
import path from "node:path"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { KV } from "@opencode/core/kv"
import { Session } from "@opencode/core/session"
import { CacheModel } from "@opencode/core/session/cache/model"
import { SessionPreflight } from "@opencode/core/session/cache/preflight"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionMessageTable } from "@opencode/core/session/sql"
import { Tool } from "@opencode/core/tool"
import { and, asc, eq } from "drizzle-orm"
import { Effect, Exit, Layer, Schema, type Scope, Stream } from "effect"
import { tmpdirScoped } from "../fixture/tmpdir"
import { it } from "../lib/effect"
import { confirmed, createSession, eventually, makeProvider, stack, turn, type Sent } from "./lib/session-cache"

// A Session on a route that takes tool changes in place, behind the scripted Anthropic provider: turns, a changed tool
// definition, a restart, a fork and a compaction, as the ledger, the preflight and the wire see them.

const provider = makeProvider()

const ask = { thinkingLoss: "ask" } as const

/** Register LOOKUP_DESCRIPTION's `lookup` and a `note` tool as direct tools; a later registration replaces them. */
const tools = (lookup: string) =>
  Effect.gen(function* () {
    const registry = yield* Tool.Service
    const tool = (name: string, description: string) => ({
      name,
      description,
      options: { codemode: false },
      input: Schema.Struct({ text: Schema.String }),
      output: Schema.String,
      execute: () => Effect.succeed({ output: "done" }),
    })
    yield* registry.transform((editor) => {
      editor.add(tool("lookup", lookup))
      editor.add(tool("note", "Write a note"))
    })
  })
const V1 = "Look something up"
const V2 = "Look something up. Each lookup may carry a Markdown body."

const run = (sessionID: Session.ID, text: string, metadata?: Record<string, unknown>) =>
  Effect.gen(function* () {
    const session = yield* Session.Service
    yield* session.prompt({ sessionID, text, resume: false, ...(metadata ? { metadata } : {}) })
    return yield* session.resume(sessionID).pipe(Effect.exit)
  })

const failureOf = (exit: Exit.Exit<void, unknown>) => {
  const outcome = SessionExecution.terminal(exit as Parameters<typeof SessionExecution.terminal>[0])
  return outcome.type === "failed" ? outcome.error : undefined
}

/** The messages of a request, one line each: role and block types, a tool change with what it defines. */
const shape = (sent: Sent) =>
  (sent.body.messages as Array<{ role: string; content: Array<Record<string, any>> }>).map(
    (message) =>
      `${message.role}: ${message.content
        .map((block) =>
          block.type === "tool_addition"
            ? `+${block.tool.definition.name} (${block.tool.definition.description})`
            : block.type === "text"
              ? `text ${String(block.text).slice(0, 12)}`
              : block.type,
        )
        .join(", ")}`,
  )
const signatures = (sent: Sent) =>
  (sent.body.messages as Array<{ content: Array<Record<string, unknown>> }>).flatMap((message) =>
    message.content.flatMap((block) => (block.type === "thinking" ? [String(block.signature)] : [])),
  )
const descriptions = (sent: Sent) =>
  (sent.body.tools as Array<{ name: string; description: string }>).map((tool) => `${tool.name}: ${tool.description}`)
const prefixes = (sent: Sent) =>
  CacheModel.normalize({
    url: sent.url,
    method: "POST",
    headers: sent.headers,
    body: JSON.stringify(sent.body),
    time: 0,
  }).blocks.map((block) => block.prefix)

const assistantIDs = (sessionID: Session.ID) =>
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    return (yield* db
      .select({ id: SessionMessageTable.id })
      .from(SessionMessageTable)
      .where(and(eq(SessionMessageTable.session_id, sessionID), eq(SessionMessageTable.type, "assistant")))
      .orderBy(asc(SessionMessageTable.seq))
      .all()
      .pipe(Effect.orDie)).map((row) => row.id)
  })

const declared = (sessionID: Session.ID) =>
  Effect.gen(function* () {
    const kv = yield* KV.Service
    return (yield* kv.get(`session-cache:${sessionID}`)) as
      | { readonly tools?: { readonly changes: ReadonlyArray<{ readonly before: string }> } }
      | undefined
  })

const collectDropped = Effect.gen(function* () {
  const bus = yield* Bus.Service
  const seen: Array<SessionEvent.Thinking.Dropped["data"]> = []
  yield* bus.subscribe(SessionEvent.Thinking.Dropped).pipe(
    Stream.runForEach((event) => Effect.sync(() => void seen.push(event.data))),
    Effect.forkScoped({ startImmediately: true }),
  )
  return seen
})

/** Run BODY on a service started over DATABASE, and stop the service after it, as a restart does. */
const service = <A, E>(
  database: string,
  body: Effect.Effect<A, E, Layer.Success<ReturnType<typeof stack>> | Scope.Scope>,
) =>
  Effect.scoped(
    Layer.build(stack(provider, { database })).pipe(Effect.flatMap((context) => body.pipe(Effect.provide(context)))),
  )

const reply = (signature: string, usage: { input: number; read?: number; write?: number }) =>
  turn({ thinking: { text: `reasoning ${signature}`, signature }, text: `answer ${signature}`, usage: { output: 5, ...usage } })

describe("tool declarations", () => {
  it.effect("a changed direct tool keeps the cache and the thinking, across restarts", () =>
    Effect.gen(function* () {
      const database = path.join((yield* tmpdirScoped()).path, "opencode.db")
      const sessionID = Session.ID.make("ses_tools_restart")
      const start = provider.requests.length

      // The build before the upgrade: the first turn sends `lookup` as it was.
      yield* service(
        database,
        Effect.gen(function* () {
          yield* createSession(sessionID, "inline")
          yield* tools(V1)
          provider.reply(reply("sig-1", { input: 10, write: 1000 }))
          expect(failureOf(yield* run(sessionID, "first", ask))).toBeUndefined()
          yield* confirmed(sessionID, 1)
        }),
      )

      // The upgrade changed `lookup`. The service restarted during a turn, and resumes it by itself.
      yield* service(
        database,
        Effect.gen(function* () {
          // The agents and tools of a service live in memory: each start sets them up again.
          yield* createSession(sessionID, "inline")
          yield* tools(V2)
          const dropped = yield* collectDropped
          const preflight = yield* SessionPreflight.Service
          const report = yield* preflight.preflight({ sessionID, text: "second" })
          expect(report.staleThinking).toBeUndefined()
          expect(report.status).toBe("hit")
          expect(report.lostTokens).toBeLessThan(20)

          const bus = yield* Bus.Service
          const session = yield* Session.Service
          yield* bus.publish(SessionEvent.Synthetic, {
            sessionID,
            text: "The server restarted while you were working. Continue from where you left off without repeating completed work.",
            description: "Continuing after restart",
            metadata: { notice: "restart" },
          })
          provider.reply(reply("sig-2", { input: 20, read: 1000, write: 60 }))
          expect(failureOf(yield* session.resume(sessionID).pipe(Effect.exit))).toBeUndefined()
          yield* confirmed(sessionID, 2)
          // Nothing was stale, so the resumed turn dropped no thinking.
          expect(yield* preflight.thinking(sessionID)).toEqual([])
          expect(dropped).toEqual([])
        }),
      )

      // A third service instance over the same storage sends the same declarations again.
      yield* service(
        database,
        Effect.gen(function* () {
          yield* createSession(sessionID, "inline")
          yield* tools(V2)
          provider.reply(reply("sig-3", { input: 20, read: 1060, write: 40 }))
          expect(failureOf(yield* run(sessionID, "third", ask))).toBeUndefined()
          yield* confirmed(sessionID, 3)
          const preflight = yield* SessionPreflight.Service
          expect(yield* preflight.thinking(sessionID)).toEqual([])
          const [, second] = yield* assistantIDs(sessionID)
          expect((yield* declared(sessionID))?.tools?.changes.map((change) => change.before)).toEqual([second])
        }),
      )

      const [one, two, three] = provider.requests.slice(start)
      // The leading tools stay those of the first turn; the new `lookup` comes after the restart notice.
      expect(descriptions(one!)).toEqual([`lookup: ${V1}`, "note: Write a note"])
      expect(descriptions(two!)).toEqual(descriptions(one!))
      expect(descriptions(three!)).toEqual(descriptions(one!))
      expect(shape(two!)).toEqual([
        "user: text first",
        "assistant: thinking, text answer sig-1",
        "user: text The server r",
        `system: +lookup (${V2})`,
      ])
      expect(shape(three!).slice(0, 5)).toEqual([...shape(two!), "assistant: thinking, text answer sig-2"])
      // Every earlier thinking block is replayed, and the provider is told to fail rather than drop a stale one.
      expect(signatures(two!)).toEqual(["sig-1"])
      expect(signatures(three!)).toEqual(["sig-1", "sig-2"])
      expect(three!.body.thinking.block_binding.prefix_mismatch_behavior).toBe("error")
      // Each request extends the prefix the one before it sent.
      expect(prefixes(two!).slice(0, prefixes(one!).length)).toEqual(prefixes(one!))
      expect(prefixes(three!).slice(0, prefixes(two!).length)).toEqual(prefixes(two!))
      expect(two!.headers["anthropic-beta"]?.split(",")).toContain("inline-tools-2026-09-15")
    }),
  )

  it.effect("a fork keeps its parent's declarations, and a compaction starts them again", () =>
    Effect.gen(function* () {
      const database = path.join((yield* tmpdirScoped()).path, "opencode.db")
      const sessionID = Session.ID.make("ses_tools_fork")
      const start = provider.requests.length
      yield* service(
        database,
        Effect.gen(function* () {
          yield* createSession(sessionID, "inline")
          yield* tools(V1)
          provider.reply(reply("sig-a", { input: 10, write: 1000 }))
          yield* run(sessionID, "first")
          yield* confirmed(sessionID, 1)
          yield* tools(V2)
          provider.reply(reply("sig-b", { input: 20, read: 1000, write: 60 }))
          yield* run(sessionID, "second")
          yield* confirmed(sessionID, 2)

          // The fork copies the history under new message IDs; its declarations follow them.
          const session = yield* Session.Service
          const fork = yield* session.fork({ sessionID })
          yield* eventually(
            declared(fork.id).pipe(Effect.map((record) => (record?.tools?.changes.length ? true : undefined))),
            "the fork's declarations",
          )
          provider.reply(reply("sig-c", { input: 20, read: 1060, write: 30 }))
          expect(failureOf(yield* run(fork.id, "in the fork"))).toBeUndefined()

          // A compaction rewrites the history, so the next request lists the current tools again.
          yield* session.compact({ sessionID })
          provider.reply(turn({ text: "## Objective\n- keep going", usage: { input: 30, output: 5, read: 1060 } }))
          yield* session.resume(sessionID).pipe(Effect.exit)
          provider.reply(reply("sig-d", { input: 50, write: 500 }))
          expect(failureOf(yield* run(sessionID, "after compaction"))).toBeUndefined()
        }),
      )
      const [one, two, forked, summary, compacted] = provider.requests.slice(start)
      expect(descriptions(forked!)).toEqual(descriptions(one!))
      expect(shape(forked!).slice(0, shape(two!).length + 1)).toEqual([
        ...shape(two!),
        "assistant: thinking, text answer sig-b",
      ])
      expect(signatures(forked!)).toEqual(["sig-a", "sig-b"])
      // The compaction request shares the Session's prefix; the request after it starts from the current tools.
      expect(descriptions(summary!)).toEqual(descriptions(one!))
      expect(prefixes(summary!).slice(0, prefixes(two!).length)).toEqual(prefixes(two!))
      expect(descriptions(compacted!)).toEqual([`lookup: ${V2}`, "note: Write a note"])
      expect(shape(compacted!).some((line) => line.startsWith("system:"))).toBe(false)
    }),
  )
})
