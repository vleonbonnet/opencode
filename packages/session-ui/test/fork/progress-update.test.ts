import { describe, expect, test } from "bun:test"
import type {
  OpenCodeEvent,
  SessionMessageAssistant,
  SessionMessageInfo,
  SessionStatus,
} from "@opencode/client/promise"
import { OpenCode } from "@opencode/client/promise"
import { createData, type CreateDataInput } from "@opencode/client/solid"
import { Predicate } from "effect"
import { createRoot, type Accessor } from "solid-js"
import { isServer } from "solid-js/web"
import { timelinePresets, type TimelineDetail } from "../../src/timeline/detail"
import { createReactiveTimelineProjection, type TimelineRow } from "../../src/timeline/projection"
import { createNextTimelineProjection } from "../../src/timeline-next/projection"

// Fork: where both timelines place a progress update, the note a model writes for the user before a tool call.

const thought = "msg_assistant:reasoning:0"

const update = "msg_assistant:reasoning:1"

const omitted = "msg_assistant:reasoning:2"

const idle: Accessor<SessionStatus> = () => ({ type: "idle" })

const busy: Accessor<SessionStatus> = () => ({ type: "busy" })

const timelines = {
  current: (messages: Accessor<SessionMessageInfo[]>, status: Accessor<SessionStatus>, detail: TimelineDetail) =>
    createReactiveTimelineProjection({
      sessionMessages: messages,
      status,
      reasoningMode: () => (detail.thinking.placement === "hidden" ? "hidden" : "compact"),
      timelineDetail: () => detail,
    }),
  next: (messages: Accessor<SessionMessageInfo[]>, status: Accessor<SessionStatus>, detail: TimelineDetail) =>
    createNextTimelineProjection({ sessionMessages: messages, status, timelineDetail: () => detail }),
}

const grep = (id: string, created: number) =>
  ({
    type: "tool",
    id,
    name: "grep",
    state: {
      status: "completed",
      input: { pattern: "fixture" },
      content: [{ type: "text", text: "parse.test.ts:12" }],
      metadata: { matches: 1 },
    },
    time: { created, ran: created, completed: created + 1 },
  }) satisfies SessionMessageAssistant["content"][number]

const assistant = (content: SessionMessageAssistant["content"], completed?: number): SessionMessageAssistant => ({
  id: "msg_assistant",
  type: "assistant",
  agent: "build",
  model: { id: "model", providerID: "provider" },
  content,
  time: { created: 1, completed },
})

const user: SessionMessageInfo = { id: "msg_user", type: "user", text: "Fix the parser test.", time: { created: 0 } }

// A thought, a search, a progress update, another search, one whose summary was omitted, a last search and the reply.
const finished = [
  user,
  assistant(
    [
      { type: "reasoning", text: "Reading the parser test.", time: { created: 2, completed: 3 } },
      grep("tool_first", 4),
      { type: "reasoning", text: "Found it; moving the read.", progress: true, time: { created: 6, completed: 7 } },
      grep("tool_second", 8),
      { type: "reasoning", text: "", progress: true, time: { created: 10, completed: 11 } },
      grep("tool_third", 12),
      { type: "text", text: "Fixed." },
    ],
    20,
  ),
] satisfies SessionMessageInfo[]

// The rows' parts: standing alone, folded into groups, and the live thought.
function layout(rows: TimelineRow.TimelineRow[]) {
  return {
    alone: rows.flatMap((row) =>
      Predicate.isTagged(row, "AssistantPart") && row.group.type === "part" ? [row.group.ref.partID] : [],
    ),
    grouped: rows.flatMap((row) =>
      Predicate.isTagged(row, "AssistantPart") && row.group.type !== "part"
        ? row.group.refs.map((ref) => ref.partID)
        : [],
    ),
    live: rows.flatMap((row) => (Predicate.isTagged(row, "Thinking") ? [row.ref.partID] : [])),
  }
}

describe("progress update placement", () => {
  const cases = (["current", "next"] as const).flatMap((timeline) =>
    timelinePresets.map((preset) => [timeline, preset.id, preset.value] as const),
  )

  test.each(cases)(
    "%s timeline, %s setting: alone and shown, while the thought follows the setting",
    (timeline, _, detail) => {
      const result = createRoot((dispose) => {
        const rows = layout(timelines[timeline](() => finished, idle, detail).rows())

        dispose()

        return rows
      })

      expect(result.alone).toContain(update)
      expect(result.grouped).not.toContain(update)
      expect([...result.alone, ...result.grouped]).not.toContain(omitted)

      // The thought beside it shows where the setting puts thoughts, so the setting would have moved the update too.
      const placement = detail.thinking.placement
      expect(result.grouped.includes(thought)).toBe(placement === "grouped")
      expect(result.alone.includes(thought)).toBe(placement === "separate")
    },
  )
})

// Solid's server build does not track, so this runs with `bun test --conditions=browser test/fork`.
describe.skipIf(isServer)("progress update while it streams", () => {
  test.each(["current", "next"] as const)(
    "%s timeline: a block streams as a thought and stands alone once the client store ends it as a progress update",
    async (timeline) => {
      const listeners = new Set<Parameters<CreateDataInput["event"]["listen"]>[0]>()
      const compact = timelinePresets.find((preset) => preset.id === "compact")!.value

      const api = OpenCode.make({
        baseUrl: "http://opencode.local",
        // The message page lists the newest message first.
        fetch: Object.assign(
          async () =>
            Response.json({
              data: [
                assistant([
                  { type: "reasoning", text: "Reading the parser test.", time: { created: 2, completed: 3 } },
                  grep("tool_first", 4),
                  { type: "reasoning", text: "Found it", time: { created: 6 } },
                ]),
                user,
              ],
              cursor: {},
            }),
          { preconnect() {} },
        ),
      })

      const setup = createRoot((dispose) => {
        const data = createData({
          api: () => api,
          directory: "/project",
          event: {
            on: () => () => {},
            listen(handler) {
              listeners.add(handler)

              return () => listeners.delete(handler)
            },
          },
        })

        const projection = timelines[timeline](() => data.session.message.list("ses_progress"), busy, compact)

        return { data, rows: () => layout(projection.rows()), dispose }
      })

      const ended: OpenCodeEvent = {
        id: "evt_ended",
        created: 8,
        type: "session.reasoning.ended",
        durable: { aggregateID: "ses_progress", seq: 1, version: 1 },
        data: {
          sessionID: "ses_progress",
          assistantMessageID: "msg_assistant",
          ordinal: 1,
          text: "Found it; moving the read.",
          progress: true,
        },
      }

      try {
        await setup.data.session.message.sync("ses_progress")
        const streaming = setup.rows()

        // The current timeline folds the live thought into the group it streams in; the New one shows it on its own row.
        if (timeline === "current") expect(streaming.grouped).toContain(update)
        else expect(streaming.live).toEqual([update])
        expect(streaming.alone).not.toContain(update)

        listeners.forEach((listener) => listener({ name: ended.type, details: ended }))
        const done = setup.rows()

        expect(done.alone).toContain(update)
        expect(done.grouped).not.toContain(update)
        expect(done.live).toEqual([])
      } finally {
        setup.dispose()
      }
    },
  )
})
