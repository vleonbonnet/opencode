import { describe, expect, test } from "bun:test"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Credential } from "@opencode/schema/credential"
import { Event } from "@opencode/schema/event"
import { IntegrationID } from "@opencode/schema/integration-id"
import { SessionEvent } from "@opencode/schema/session-event"
import { SessionID } from "@opencode/schema/session-id"
import { SessionMessage } from "@opencode/schema/session-message"
import { Deferred, Effect, Exit, Fiber, Option, Schema, Stream } from "effect"
import { it } from "../../core/test/lib/effect"
import type { OpenCodeEvent } from "@opencode/protocol/groups/event"
import { EventFeed } from "../src/event-feed"

const Internal = Bus.ephemeral({ type: "test.internal", schema: { value: Schema.String } })

const event = (id: string): Event.Payload<typeof Agent.Event.Updated> => ({
  id: Event.ID.make(`evt_${id}`),
  created: Date.now(),
  type: Agent.Event.Updated.type,
  data: {},
})

const internal = (value: string): Event.Payload<typeof Internal> => ({
  id: Event.ID.create(),
  created: Date.now(),
  type: Internal.type,
  data: { value },
})

const call = {
  sessionID: SessionID.make("ses_progress"),
  assistantMessageID: SessionMessage.ID.make("msg_progress"),
  id: "call_progress",
}

type Metadata = SessionEvent.Tool.Progress["data"]["metadata"]

const progress = (metadata: Metadata): SessionEvent.Tool.Progress => ({
  id: Event.ID.create(),
  created: Date.now(),
  type: "session.tool.progress",
  data: { ...call, metadata },
})

const row = (tool: string, status: string) => Object.freeze({ tool, status })

// Publishes each event in turn and returns what the stream got, decoded.
const received = (
  source: ReturnType<typeof makeSource>,
  stream: Stream.Stream<string, EventFeed.Error>,
  events: ReadonlyArray<Event.Payload>,
) =>
  Effect.gen(function* () {
    for (const event of events) yield* source.publish(event)
    yield* source.publish(event("end"))
    const frames = yield* stream.pipe(
      Stream.map((frame): OpenCodeEvent => JSON.parse(frame.slice("data: ".length))),
      Stream.takeWhile((event) => event.id !== "evt_end"),
      Stream.runCollect,
    )
    return Array.from(frames)
  })

// The metadata a client has after each event it got.
const follow = (events: ReadonlyArray<OpenCodeEvent>) =>
  events.reduce<ReadonlyArray<Metadata>>((known, event) => {
    if (event.type === "session.tool.progress") return [...known, event.data.metadata]
    if (event.type !== "experimental.session.tool.progress.changed") return known
    const before = known.at(-1) ?? {}
    const lists = Object.entries(event.data.lists).map(([field, list]) => {
      const last = before[field]
      const items = Array.isArray(last) ? last.slice(0, list.length) : []
      for (const item of list.items) items[item.index] = item.value
      return [field, items] as const
    })
    return [...known, { ...before, ...event.data.metadata, ...Object.fromEntries(lists) }]
  }, [])

function makeSource() {
  let subscriber: Bus.Subscriber | undefined
  return {
    observe: (next: Bus.Subscriber) =>
      Effect.sync(() => {
        subscriber = next
        return Effect.sync(() => {
          if (subscriber === next) subscriber = undefined
        })
      }),
    publish: (event: Event.Payload) => Effect.suspend(() => (subscriber ? subscriber(event) : Effect.void)),
  }
}

describe("EventFeed", () => {
  test("preserves the public SSE frame encoding", () => {
    const payload = event("wire")
    expect(EventFeed.frame(payload)).toBe(`data: ${JSON.stringify(payload)}\n\n`)
  })

  it.effect("encodes once and delivers the same frame to every subscriber", () =>
    Effect.gen(function* () {
      let encodes = 0
      const source = makeSource()
      const feed = yield* EventFeed.make(source.observe, {
        encode: (event) => {
          encodes += 1
          return event.type
        },
      })
      const first = (yield* feed.subscribe()).events
      const second = (yield* feed.subscribe()).events
      const left = yield* first.pipe(Stream.take(1), Stream.runCollect, Effect.forkScoped)
      const right = yield* second.pipe(Stream.take(1), Stream.runCollect, Effect.forkScoped)

      yield* source.publish(event("example"))

      expect([Array.from(yield* Fiber.join(left)), Array.from(yield* Fiber.join(right))]).toEqual([
        [Agent.Event.Updated.type],
        [Agent.Event.Updated.type],
      ])
      expect(encodes).toBe(1)
    }),
  )

  it.effect("delivers only the requested event types to filtered subscribers", () =>
    Effect.gen(function* () {
      const source = makeSource()
      const feed = yield* EventFeed.make(source.observe, { encode: (event) => event.type })
      const filtered = (yield* feed.subscribe([Credential.Event.Switched.type])).events
      const all = (yield* feed.subscribe()).events
      const left = yield* filtered.pipe(Stream.take(1), Stream.runCollect, Effect.forkScoped)
      const right = yield* all.pipe(Stream.take(2), Stream.runCollect, Effect.forkScoped)

      yield* source.publish(event("ignored"))
      yield* source.publish({
        id: Event.ID.create(),
        created: Date.now(),
        type: Credential.Event.Switched.type,
        data: {
          credentialID: Credential.ID.make("cred_test"),
          integrationID: IntegrationID.make("openai"),
        },
      })

      expect(Array.from(yield* Fiber.join(left))).toEqual([Credential.Event.Switched.type])
      expect(Array.from(yield* Fiber.join(right))).toEqual([Agent.Event.Updated.type, Credential.Event.Switched.type])
    }),
  )

  it.effect("fails only the subscriber that exceeds its lag capacity", () =>
    Effect.gen(function* () {
      const source = makeSource()
      const feed = yield* EventFeed.make(source.observe, {
        capacity: 1,
        encode: (event) => event.id,
      })
      const slow = (yield* feed.subscribe()).events
      const fast = (yield* feed.subscribe()).events
      const first = yield* Deferred.make<void>()
      const second = yield* Deferred.make<void>()
      const received = new Array<string>()
      const fastFiber = yield* fast.pipe(
        Stream.take(3),
        Stream.runForEach((frame) =>
          Effect.sync(() => received.push(frame)).pipe(
            Effect.andThen(
              frame === "evt_one"
                ? Deferred.succeed(first, undefined)
                : frame === "evt_two"
                  ? Deferred.succeed(second, undefined)
                  : Effect.void,
            ),
          ),
        ),
        Effect.forkScoped,
      )

      yield* source.publish(event("one"))
      yield* Deferred.await(first)
      yield* source.publish(event("two"))
      yield* Deferred.await(second)
      yield* source.publish(event("three"))

      yield* Fiber.join(fastFiber)

      const result = yield* slow.pipe(Stream.runCollect, Effect.exit)
      expect(received).toEqual(["evt_one", "evt_two", "evt_three"])
      expect(Exit.isFailure(result)).toBeTrue()
      if (Exit.isSuccess(result)) return
      expect(Option.getOrUndefined(Exit.findErrorOption(result))).toBeInstanceOf(EventFeed.SubscriberOverflowError)
    }),
  )

  it.effect("delivers global credential events to public subscribers", () =>
    Effect.gen(function* () {
      const source = makeSource()
      const feed = yield* EventFeed.make(source.observe, { encode: (event) => event.type })
      const stream = (yield* feed.subscribe()).events
      const received = yield* stream.pipe(Stream.take(1), Stream.runCollect, Effect.forkScoped)

      yield* source.publish({
        id: Event.ID.create(),
        created: Date.now(),
        type: Credential.Event.Switched.type,
        data: {
          credentialID: Credential.ID.make("cred_test"),
          integrationID: IntegrationID.make("openai"),
        },
      })

      expect(Array.from(yield* Fiber.join(received))).toEqual([Credential.Event.Switched.type])
    }),
  )

  it.effect("filters internal events before they consume subscriber capacity", () =>
    Effect.gen(function* () {
      const source = makeSource()
      const feed = yield* EventFeed.make(source.observe, { capacity: 1, encode: (event) => event.type })
      const stream = (yield* feed.subscribe()).events

      yield* source.publish(internal("one"))
      yield* source.publish(internal("two"))
      yield* source.publish(event("public"))

      expect(Array.from(yield* stream.pipe(Stream.take(1), Stream.runCollect))).toEqual([Agent.Event.Updated.type])
    }),
  )

  it.effect("sends a call's progress whole once, then what changed, to a stream that asks for changes", () =>
    Effect.gen(function* () {
      const source = makeSource()
      const feed = yield* EventFeed.make(source.observe)
      const changes = (yield* feed.subscribe(undefined, { progress: "changes" })).events
      const whole = (yield* feed.subscribe()).events
      const [a, b] = [row("a", "running"), row("b", "running")]
      const done = row("a", "completed")
      const updates = [
        progress({ background: true }),
        progress({ background: true, toolCalls: [a] }),
        progress({ background: true, toolCalls: [a, b] }),
        progress({ background: true, toolCalls: [done, b] }),
        progress({ background: true, toolCalls: [done, b] }),
        progress({ background: false, toolCalls: [done] }),
      ]

      const got = yield* received(source, changes, updates)
      expect(got.map((event) => event.type)).toEqual([
        "session.tool.progress",
        "experimental.session.tool.progress.changed",
        "experimental.session.tool.progress.changed",
        "experimental.session.tool.progress.changed",
        "experimental.session.tool.progress.changed",
      ])
      expect(got.slice(1).map((event) => event.data)).toEqual([
        { ...call, metadata: { toolCalls: [a] }, lists: {} },
        { ...call, metadata: {}, lists: { toolCalls: { length: 2, items: [{ index: 1, value: b }] } } },
        { ...call, metadata: {}, lists: { toolCalls: { length: 2, items: [{ index: 0, value: done }] } } },
        { ...call, metadata: { background: false }, lists: { toolCalls: { length: 1, items: [] } } },
      ])
      expect(follow(got).at(-1)).toEqual({ background: false, toolCalls: [done] })
      expect(yield* received(source, whole, [])).toEqual(JSON.parse(JSON.stringify(updates)))
    }),
  )

  it.effect("sends the whole of a call to a stream opened while it runs, and after it ended or lost a field", () =>
    Effect.gen(function* () {
      const source = makeSource()
      const feed = yield* EventFeed.make(source.observe)
      const first = (yield* feed.subscribe(undefined, { progress: "changes" })).events
      yield* source.publish(progress({ toolCalls: [row("a", "running")] }))
      const late = (yield* feed.subscribe(undefined, { progress: "changes" })).events
      const failed: SessionEvent.Tool.Failed = {
        id: Event.ID.create(),
        created: Date.now(),
        type: "session.tool.failed",
        durable: { aggregateID: call.sessionID, seq: Event.Seq.make(1), version: Event.Version.make(2) },
        data: { ...call, error: { type: "aborted", message: "Stopped" }, executed: false },
      }
      yield* source.publish(progress({ toolCalls: [row("a", "completed")], files: [] }))
      yield* source.publish(progress({ toolCalls: [row("a", "completed")] }))
      yield* source.publish(failed)
      yield* source.publish(progress({ toolCalls: [row("a", "completed")] }))

      expect((yield* received(source, first, [])).map((event) => event.type)).toEqual([
        "session.tool.progress",
        "experimental.session.tool.progress.changed",
        "session.tool.progress",
        "session.tool.failed",
        "session.tool.progress",
      ])
      // The second stream ends at the event the first one's check published.
      expect((yield* received(source, late, [])).map((event) => event.type)).toEqual([
        "session.tool.progress",
        "session.tool.progress",
        "session.tool.failed",
        "session.tool.progress",
      ])
    }),
  )

  it.effect("notices what a tool changed in an object it sent before", () =>
    Effect.gen(function* () {
      const source = makeSource()
      const feed = yield* EventFeed.make(source.observe)
      const stream = (yield* feed.subscribe(undefined, { progress: "changes" })).events
      const item = { name: "a", done: 0 }
      const state = { items: [item, { name: "b", done: 0 }], total: { done: 0 } }
      yield* source.publish(progress(state))
      item.done = 1
      state.total.done = 1
      yield* source.publish(progress(state))

      expect((yield* received(source, stream, [])).at(-1)?.data).toEqual({
        ...call,
        metadata: { total: { done: 1 } },
        lists: { items: { length: 2, items: [{ index: 0, value: { name: "a", done: 1 } }] } },
      })
    }),
  )

  it.effect("keeps a stream's types, and encodes a change once for the streams that have the same", () =>
    Effect.gen(function* () {
      let encodes = 0
      const source = makeSource()
      const feed = yield* EventFeed.make(source.observe, {
        encode: (event) => {
          encodes += 1
          return EventFeed.frame(event)
        },
      })
      const other = (yield* feed.subscribe([Agent.Event.Updated.type], { progress: "changes" })).events
      const left = (yield* feed.subscribe(undefined, { progress: "changes" })).events
      const right = (yield* feed.subscribe(["session.tool.progress", Agent.Event.Updated.type], {
        progress: "changes",
      })).events
      yield* source.publish(progress({ toolCalls: [row("a", "running")] }))
      yield* source.publish(progress({ toolCalls: [row("a", "completed")] }))

      expect(encodes).toBe(2)
      expect(yield* received(source, other, [])).toEqual([])
      const types: Array<OpenCodeEvent["type"]> = [
        "session.tool.progress",
        "experimental.session.tool.progress.changed",
      ]
      expect((yield* received(source, left, [])).map((event) => event.type)).toEqual(types)
      expect((yield* received(source, right, [])).map((event) => event.type)).toEqual(types)
    }),
  )

  it.effect("disconnects current subscribers after an encoding failure and continues for later subscribers", () =>
    Effect.gen(function* () {
      const source = makeSource()
      const feed = yield* EventFeed.make(source.observe, {
        encode: (event) => {
          if (event.id === Event.ID.make("evt_bad")) throw new Error("invalid event")
          return event.id
        },
      })
      const current = (yield* feed.subscribe()).events
      const failed = yield* current.pipe(Stream.runCollect, Effect.exit, Effect.forkScoped)

      yield* source.publish(event("bad"))
      const exit = yield* Fiber.join(failed)

      const next = (yield* feed.subscribe()).events
      const received = yield* next.pipe(Stream.take(1), Stream.runCollect, Effect.forkScoped)
      yield* source.publish(event("good"))

      expect(Exit.isFailure(exit)).toBeTrue()
      if (Exit.isSuccess(exit)) return
      expect(Option.getOrUndefined(Exit.findErrorOption(exit))).toBeInstanceOf(EventFeed.EncodingError)
      expect(Array.from(yield* Fiber.join(received))).toEqual(["evt_good"])
    }),
  )
})

it.live("each stream gets its own ID, and a failing extension never fails it", () =>
  Effect.gen(function* () {
    const source = makeSource()
    const opened: Array<{ stream: string; send: Parameters<EventFeed.Extension["open"]>[1] }> = []
    const feed = yield* EventFeed.make(source.observe, {
      extensions: [
        { open: () => Effect.die(new Error("broken")) },
        { open: (stream, send) => Effect.sync(() => void opened.push({ stream, send })) },
      ],
    })
    const first = yield* feed.subscribe()
    const second = yield* feed.subscribe()
    expect(opened.map((item) => item.stream)).toEqual([first.id, second.id])
    expect(first.id).not.toBe(second.id)
    // A cyclic payload cannot be encoded; it is dropped instead of failing the stream.
    const cyclic: Record<string, unknown> = {}
    cyclic.self = cyclic
    const send = opened[0]?.send
    if (send) yield* send({ ...event("bad"), data: cyclic })
    yield* source.publish(event("ok"))
    const [frame] = yield* first.events.pipe(
      Stream.take(1),
      Stream.runCollect,
      Effect.map((frames) => Array.from(frames)),
    )
    expect(frame && JSON.parse(frame.slice("data: ".length)).id).toBe("evt_ok")
  }),
)
