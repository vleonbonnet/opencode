import { describe, expect, test } from "bun:test"
import { DateTime, Effect, Layer } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Agent } from "@opencode/core/agent"
import { Form } from "@opencode/core/form"
import { Model } from "@opencode/core/model"
import { Permission } from "@opencode/core/permission"
import { Provider } from "@opencode/core/provider"
import { Session } from "@opencode/core/session"
import { SessionMessage } from "@opencode/core/session/message"
import { Tool } from "@opencode/core/tool"
import { QuestionTool } from "@opencode/core/tool/plugin/question"
import { QuestionBody } from "@opencode/core/tool/plugin/question-body"
import { testEffect } from "../lib/effect"
import { permissionLayer } from "../lib/permission"
import { executeTool, registerToolPlugin, toolIdentity, toolNodeReplacements } from "../lib/tool"

const sessionID = Session.ID.make("ses_question_body_test")
const created = DateTime.makeUnsafe(0)
const callID = "call-question"

const reasoning = (text: string, progress?: true) =>
  SessionMessage.AssistantReasoning.make({ type: "reasoning", text, ...(progress ? { progress } : {}) })
const text = (value: string) => SessionMessage.AssistantText.make({ type: "text", text: value })
const call = (id: string, name = "question") =>
  SessionMessage.AssistantTool.make({
    type: "tool",
    id,
    name,
    state: SessionMessage.ToolStateRunning.make({ status: "running", input: {}, metadata: {} }),
    time: { created },
  })
const assistant = (content: SessionMessage.Assistant["content"]) =>
  SessionMessage.Assistant.make({
    id: toolIdentity.messageID,
    type: "assistant",
    agent: Agent.defaultID,
    model: { id: Model.ID.make("claude-opus-5-5"), providerID: Provider.ID.make("anthropic") },
    content,
    time: { created },
  })

let stored: SessionMessage.Info | undefined
let asked: Form.CreateInput | undefined

const questionToolNode = makeLocationNode({
  name: "test/question-body-plugin",
  layer: Layer.effectDiscard(registerToolPlugin(QuestionTool.Plugin)),
  deps: [Tool.node, Permission.node, Form.node, Session.node],
})

const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([Tool.node, questionToolNode]), [
    ...toolNodeReplacements(permissionLayer({ assert: () => Effect.void })),
    Form.node.replace(
      Layer.mock(Form.Service, {
        ask: (input: Form.CreateInput) =>
          Effect.sync((): Form.TerminalState => {
            asked = input
            return { status: "answered", answer: { q0: "Post it" } }
          }),
      }),
    ),
    Session.node.replace(
      Layer.mock(Session.Service, {
        message: (input) => Effect.succeed(input.messageID === toolIdentity.messageID ? stored : undefined),
        revert: {
          stage: () => Effect.die("unused"),
          clear: () => Effect.die("unused"),
          commit: () => Effect.die("unused"),
        },
      }),
    ),
  ]),
)

const ask = (body?: string) =>
  Effect.gen(function* () {
    asked = undefined
    const registry = yield* Tool.Service
    return yield* executeTool(registry, {
      sessionID,
      ...toolIdentity,
      call: {
        type: "tool-call",
        id: callID,
        name: QuestionTool.name,
        input: {
          questions: [
            {
              question: "Post the reply?",
              header: "Reply",
              ...(body === undefined ? {} : { body }),
              options: [{ label: "Post it", description: "Reply in the thread" }],
            },
          ],
        },
      },
    })
  })

describe("QuestionBody.afterProgress", () => {
  test("finds a progress update between the previous tool call and this one, with no text", () => {
    expect(QuestionBody.afterProgress([reasoning("Thinking."), reasoning("A note.", true), call(callID)], callID)).toBe(
      true,
    )
    expect(QuestionBody.afterProgress([reasoning("A note.", true), call(callID)], "call-other")).toBe(false)
    expect(QuestionBody.afterProgress([reasoning("Thinking."), call(callID)], callID)).toBe(false)
    expect(QuestionBody.afterProgress([reasoning("A note.", true), text("Here it is."), call(callID)], callID)).toBe(
      false,
    )
    // A progress update introduces the call after it, not a later one.
    expect(
      QuestionBody.afterProgress([reasoning("A note.", true), call("call-read", "read"), call(callID)], callID),
    ).toBe(false)
    expect(QuestionBody.afterProgress([reasoning("A note.", true), text("  "), call(callID)], callID)).toBe(true)
  })
})

describe("QuestionTool body", () => {
  it.effect("refuses a question after a progress update unless it carries a body", () =>
    Effect.gen(function* () {
      stored = assistant([
        reasoning("Checking the thread."),
        reasoning("Claude writes: section 5.", true),
        call(callID),
      ])
      expect(yield* ask()).toEqual({
        status: "error",
        error: { type: "tool.execution", message: QuestionBody.refusal },
      })
      expect(asked).toBeUndefined()

      expect(yield* ask("   ")).toMatchObject({ status: "error", error: { message: QuestionBody.refusal } })
      expect(asked).toBeUndefined()

      const body = "Justin asked whether hardening goes in the QSRR. It is **section 5**."
      expect(yield* ask(body)).toMatchObject({ status: "completed", output: { answers: [["Post it"]] } })
      expect(asked?.fields[0]).toMatchObject({ key: "q0", description: "Post the reply?", body })
    }),
  )

  it.effect("asks a question whose context arrived as text, or that follows no progress update", () =>
    Effect.gen(function* () {
      stored = assistant([reasoning("A note.", true), text("Justin asked about hardening."), call(callID)])
      expect(yield* ask()).toMatchObject({ status: "completed" })
      expect(asked?.fields[0]).not.toHaveProperty("body")

      stored = assistant([reasoning("Checking the thread."), call(callID)])
      expect(yield* ask()).toMatchObject({ status: "completed" })

      stored = undefined
      expect(yield* ask()).toMatchObject({ status: "completed" })
    }),
  )

  it.effect("tells the model about the body in the tool's description and input schema", () =>
    Effect.gen(function* () {
      const registry = yield* Tool.Service
      const snapshot = yield* registry.snapshot(undefined)
      const definition = snapshot.definitions.find((tool) => tool.name === QuestionTool.name)
      expect(definition?.description).toContain(QuestionBody.note)
      expect(definition?.inputSchema).toHaveProperty("properties.questions.items.properties.body.type", "string")
    }),
  )
})
