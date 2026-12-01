import { expect, test } from "bun:test"
import type { SessionMessageInfo } from "@opencode/client"
import { waitForHighlightedFrame } from "../fixture/frame"
import { reduceSessionRows } from "../../src/routes/session/rows"
import { bootSession, lineOf, session } from "./fixture/session-app"

const LABEL = "Progress update (summary)"
const model = { providerID: "fixture", id: "fixture" }

const history: SessionMessageInfo[] = [
  { type: "user", id: "msg_user", text: "Deploy it", time: { created: 0 } },
  {
    type: "assistant",
    id: "msg_assistant",
    agent: "build",
    model,
    finish: "stop",
    time: { created: 1, completed: 3 },
    content: [
      { type: "reasoning", text: "**Plan**\n\nA private thought body", time: { created: 1, completed: 2 } },
      {
        type: "reasoning",
        text: "Config checked; asking for the target.",
        progress: true,
        time: { created: 2, completed: 2 },
      },
      // `display: "omitted"` returns a progress update without text.
      { type: "reasoning", text: "", progress: true, time: { created: 2, completed: 2 } },
      {
        type: "tool",
        id: "call_question",
        name: "question",
        time: { created: 2, ran: 2, completed: 3 },
        state: {
          status: "completed",
          input: {
            questions: [
              {
                question: "Which target?",
                header: "Target",
                body: "## Deploy context\n\nStaging failed twice.",
                options: [{ label: "Staging" }, { label: "Production" }],
              },
            ],
          },
          metadata: { answers: [["Staging"]] },
          content: [{ type: "text", text: "Staging" }],
        },
      },
      { type: "text", text: "All done" },
    ],
  },
]

test("a stored progress update stands alone instead of joining the thoughts' activity group", () => {
  const rows = reduceSessionRows(history, new Set(), false, "low")
  // The note and the question stand alone; the thought joins the activity summary, and the empty note shows nothing.
  expect(rows.flatMap((row) => (row.type === "part" ? [row.ref.partID] : []))).toEqual([
    "reasoning:1",
    "call_question",
    "text:0",
  ])
  expect(rows.filter((row) => row.type === "group").map((row) => row.type === "group" && row.kind)).toEqual([
    "activity",
  ])
})

test.each([
  [44, "hide"],
  [100, "hide"],
  [100, "show"],
] as const)(
  "at %i columns with thinking %s, a stored progress update shows its labelled summary once",
  async (width, thinking) => {
    await using app = await bootSession({ messages: history, width, height: 40, config: { session: { thinking } } })
    const frame = await waitForHighlightedFrame(app.setup, (frame) => frame.includes("All done"))
    expect(frame).toContain(LABEL)
    expect(frame.replace(/\s+/g, " ")).toContain("Config checked; asking for the target.")
    // The empty update renders nothing, so the label shows once.
    expect(frame.split(LABEL)).toHaveLength(2)
    // Thoughts stay collapsed in their activity summary.
    expect(frame).not.toContain("A private thought body")
    expect(lineOf(frame, "Config checked")).toBe(lineOf(frame, LABEL) + 1)
  },
)

test("the answered question row shows its body before the question", async () => {
  await using app = await bootSession({ messages: history, width: 100, height: 40 })
  const frame = await waitForHighlightedFrame(app.setup, (frame) => frame.includes("Staging failed twice."))
  expect(frame).not.toContain("## Deploy context")
  expect(lineOf(frame, "Deploy context")).toBeLessThan(lineOf(frame, "Staging failed twice."))
  expect(lineOf(frame, "Staging failed twice.")).toBeLessThan(lineOf(frame, "Which target?"))
  expect(lineOf(frame, "Staging", lineOf(frame, "Which target?"))).toBe(lineOf(frame, "Which target?") + 1)
})

test("a streaming thought becomes a labelled progress update when its end marks it, with thinking hidden", async () => {
  await using app = await bootSession({ messages: history, width: 100, height: 40 })
  await waitForHighlightedFrame(app.setup, (frame) => frame.includes("All done"))
  const ids = { sessionID: session.id, assistantMessageID: "msg_live" }
  app.emit({
    id: "evt_live_step",
    created: 10,
    type: "session.step.started",
    durable: { aggregateID: session.id, seq: 1, version: 1 },
    data: { ...ids, agent: "build", model, started: 10 },
  })
  app.emit({
    id: "evt_live_reasoning_started",
    created: 11,
    type: "session.reasoning.started",
    durable: { aggregateID: session.id, seq: 2, version: 1 },
    data: { ...ids, ordinal: 0 },
  })
  app.emit({
    id: "evt_live_reasoning_delta",
    created: 12,
    type: "session.reasoning.delta",
    data: { ...ids, ordinal: 0, delta: "Reading the deploy log next." },
  })
  // Until its end, the block is an ordinary thought: hidden thinking shows only its status.
  await app.setup.waitForFrame((frame) => frame.includes("Thinking"))
  expect(app.setup.captureCharFrame().split(LABEL)).toHaveLength(2)
  expect(app.setup.captureCharFrame()).not.toContain("Reading the deploy log next.")
  app.emit({
    id: "evt_live_reasoning_ended",
    created: 13,
    type: "session.reasoning.ended",
    durable: { aggregateID: session.id, seq: 3, version: 1 },
    data: { ...ids, ordinal: 0, text: "Reading the deploy log next.", progress: true },
  })
  const frame = await waitForHighlightedFrame(app.setup, (frame) => frame.includes("Reading the deploy log next."))
  // The live note follows the stored one, its summary on the line under its label, and no thought is left behind.
  const label = lineOf(frame, LABEL, lineOf(frame, LABEL))
  expect(label).toBeGreaterThan(lineOf(frame, "All done"))
  expect(lineOf(frame, "Reading the deploy log next.")).toBe(label + 1)
  expect(frame).not.toContain("Thinking")
})
