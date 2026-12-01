import { describe, expect, test } from "bun:test"
import type { MessageListOutput } from "@opencode/client/promise"
import { createSessionTransport } from "../../../src/mini/stream-v2.transport"
import { createFooterApiFixture } from "../../mini/fixture/footer-api"
import { client, connected, durable, feed } from "./fixture/transport"

const SUMMARY = "Checking the deploy log."
const NOTE = `_Progress update (summary):_ ${SUMMARY}`
const note = { kind: "assistant", source: "assistant", messageID: "msg_assistant", partID: "progress:0" } as const

function reasoningDelta(delta: string, sessionID = "ses_1") {
  return {
    id: "evt_reasoning_delta",
    created: 1,
    type: "session.reasoning.delta",
    data: { sessionID, assistantMessageID: "msg_assistant", ordinal: 0, delta },
  } as const
}

function reasoningEnded(text: string, progress: boolean, sessionID = "ses_1") {
  return {
    id: "evt_reasoning_ended",
    created: 2,
    type: "session.reasoning.ended",
    durable: durable(sessionID),
    data: { sessionID, assistantMessageID: "msg_assistant", ordinal: 0, text, ...(progress ? { progress } : {}) },
  } as const
}

async function settle(condition: () => boolean) {
  for (let index = 0; index < 200 && !condition(); index++) await Bun.sleep(0)
}

describe.each([true, false])("Mini with thinking shown=%p", (thinking) => {
  test("a progress block streams as a thought, then its end writes the labelled note once", async () => {
    const events = feed()
    events.push(connected())
    const ui = createFooterApiFixture()
    const transport = await createSessionTransport({
      sdk: client({ stream: events }),
      sessionID: "ses_1",
      thinking,
      footer: ui.api,
    })
    try {
      events.push(reasoningDelta(SUMMARY))
      await Bun.sleep(0)
      expect(ui.commits.map((commit) => commit.text)).toEqual(thinking ? [`Thinking: ${SUMMARY}`] : [])
      events.push(reasoningEnded(SUMMARY, true))
      // A redelivered end does not write the note again.
      events.push(reasoningEnded(SUMMARY, true))
      await settle(() => ui.commits.some((commit) => commit.phase === "final"))
      await Bun.sleep(0)
      expect(ui.commits.slice(thinking ? 1 : 0)).toEqual([
        { ...note, phase: "progress", text: NOTE },
        { ...note, phase: "final", text: "" },
      ])
    } finally {
      await transport.close()
    }
  })

  test("a progress update without text writes nothing", async () => {
    const events = feed()
    events.push(connected())
    const ui = createFooterApiFixture()
    const transport = await createSessionTransport({
      sdk: client({ stream: events }),
      sessionID: "ses_1",
      thinking,
      footer: ui.api,
    })
    try {
      events.push(reasoningEnded("", true))
      events.push(reasoningEnded("[REDACTED]", true))
      await Bun.sleep(0)
      await Bun.sleep(0)
      expect(ui.commits).toEqual([])
    } finally {
      await transport.close()
    }
  })

  test("a stored progress update replays as its note, never as a thought", async () => {
    const events = feed()
    events.push(connected())
    const messages: MessageListOutput["data"] = [
      {
        id: "msg_assistant",
        type: "assistant",
        agent: "build",
        model: { providerID: "test", id: "model" },
        content: [
          { type: "reasoning", text: "A private thought" },
          { type: "reasoning", text: SUMMARY, progress: true },
          { type: "reasoning", text: "", progress: true },
          { type: "text", text: "Done" },
        ],
        time: { created: 1, completed: 2 },
      },
    ]
    const ui = createFooterApiFixture()
    const transport = await createSessionTransport({
      sdk: client({ stream: events, messages: { ses_1: messages } }),
      sessionID: "ses_1",
      thinking,
      replay: true,
      footer: ui.api,
    })
    try {
      expect(ui.commits.map((commit) => [commit.partID, commit.phase, commit.text])).toEqual([
        ...(thinking ? [["reasoning:0", "progress", "Thinking: A private thought"]] : []),
        ["progress:1", "progress", NOTE],
        ["progress:1", "final", ""],
        ["text:0", "progress", "Done"],
      ])
    } finally {
      await transport.close()
    }
  })

  test("a subagent's progress update replaces its thought in the inspector", async () => {
    const events = feed()
    events.push(connected())
    const ui = createFooterApiFixture()
    const transport = await createSessionTransport({
      sdk: client({
        stream: events,
        messages: {
          ses_child: [
            {
              id: "msg_stored",
              type: "assistant",
              agent: "explore",
              model: { providerID: "test", id: "model" },
              content: [{ type: "reasoning", text: "Stored summary.", progress: true }],
              time: { created: 1, completed: 2 },
            },
          ],
        },
      }),
      sessionID: "ses_1",
      thinking,
      footer: ui.api,
    })
    const detail = () =>
      ui.events.flatMap((event) => (event.type === "stream.subagent" ? [event.state] : [])).at(-1)?.details.ses_child
    try {
      events.push({
        id: "evt_subagent_input",
        created: 1,
        type: "session.tool.input.started",
        durable: durable("ses_1"),
        data: { sessionID: "ses_1", assistantMessageID: "msg_parent", id: "call_subagent", name: "subagent" },
      })
      events.push({
        id: "evt_subagent_called",
        created: 2,
        type: "session.tool.called",
        durable: durable("ses_1", 1),
        data: {
          sessionID: "ses_1",
          assistantMessageID: "msg_parent",
          id: "call_subagent",
          input: { agent: "explore", description: "Inspect", prompt: "inspect" },
          executed: true,
        },
      })
      events.push({
        id: "evt_subagent_progress",
        created: 3,
        type: "session.tool.progress",
        data: {
          sessionID: "ses_1",
          assistantMessageID: "msg_parent",
          id: "call_subagent",
          metadata: { sessionID: "ses_child", status: "running" },
        },
      })
      await settle(() => ui.events.some((event) => event.type === "stream.subagent" && event.state.tabs.length > 0))
      transport.selectSubagent("ses_child")
      await settle(() => detail() !== undefined)
      // The stored update hydrates as its note.
      expect(detail()?.commits.map((commit) => commit.text)).toEqual(["_Progress update (summary):_ Stored summary."])

      events.push(reasoningDelta(SUMMARY, "ses_child"))
      await settle(() => detail()?.commits.length === (thinking ? 2 : 1))
      expect(detail()?.commits.at(-1)?.text).toBe(
        thinking ? `Thinking: ${SUMMARY}` : "_Progress update (summary):_ Stored summary.",
      )
      events.push(reasoningEnded(SUMMARY, true, "ses_child"))
      await settle(() => detail()?.commits.at(-1)?.text === NOTE)
      expect(detail()?.commits.map((commit) => commit.text)).toEqual([
        "_Progress update (summary):_ Stored summary.",
        NOTE,
      ])
    } finally {
      await transport.close()
    }
  })
})
