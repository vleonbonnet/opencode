import { expect } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { ai, LanguageModel, StreamEvent } from "@opencode/ai/effect"
import { OpenAIChat } from "@opencode/ai/protocols/openai-chat"
import { TestLLM } from "@opencode/ai/testing"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Permission } from "@opencode/core/permission"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionHistory } from "@opencode/core/session/history"
import { SessionMessage } from "@opencode/core/session/message"
import type { SessionModelRequest } from "@opencode/core/session/model-request"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SessionPendingInteraction } from "@opencode/core/session/runner/pending-interaction"
import { SessionStep } from "@opencode/core/session/runner/step"
import { SessionMessageTable, SessionTable } from "@opencode/core/session/sql"
import { Snapshot } from "@opencode/core/snapshot"
import { Tool } from "@opencode/core/tool"
import { ToolOutput } from "@opencode/core/tool-output"
import { QuestionTool } from "@opencode/core/tool/plugin/question"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { eq } from "drizzle-orm"
import { Effect, Exit, Layer } from "effect"
import { tempGlobalLayer } from "../fixture/global"
import { testEffect } from "../lib/effect"

// The step fixture of the upstream SessionStep tests, saving truncated tool text under a temporary data directory.
const it = testEffect(
  Layer.merge(
    AppNodeBuilder.build(LayerNode.group([Database.node, Bus.node, SessionProjector.node, ToolOutput.node]), [
      Bus.node.replace(Bus.configured({ persist: true })),
      // Truncated tool text is saved under the global data directory.
      Global.node.replace(tempGlobalLayer),
    ]),
    TestLLM.testLayer(),
  ),
)

/** Runs one step whose only tool call, to NAME, ends with `executeTool`; returns how the step ended and the call. */
const oneToolCall = (
  executeTool: SessionModelRequest.Prepared["executeTool"],
  options: { readonly name?: string; readonly locationClosed?: boolean } = {},
) =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const llm = yield* TestLLM.Test
    const sessionID = Session.ID.create()
    const assistantMessageID = SessionMessage.ID.create()
    const steps = yield* SessionStep.make.pipe(
      Effect.provide(
        Layer.mock(Snapshot.Service)({
          capture: () => Effect.succeed(Snapshot.ID.make("snapshot")),
          files: () => Effect.succeed([]),
        }),
      ),
    )
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
      .onConflictDoNothing()
      .run()
    yield* db
      .insert(SessionTable)
      .values({ id: sessionID, project_id: Project.ID.global, slug: "step", directory: "/project", version: "test" })
      .run()
    const model = SessionRunnerModel.resolved(
      LanguageModel.make({ id: "test-model", provider: "test", route: OpenAIChat.route }),
      {
        capabilities: { tools: true, input: ["text"], output: ["text"] },
        limit: { context: 100_000, output: 1_000 },
        cost: [],
      },
    )
    yield* llm.push(
      TestLLM.complete(
        { reason: "tool-calls" },
        StreamEvent.toolCall({ id: "call-test", name: options.name ?? "test", input: {} }),
      ),
    )
    const exit = yield* steps
      .attempt({
        isLocationClosed: () => options.locationClosed === true,
        sessionID,
        assistantMessageID,
        agent: Agent.defaultID,
        model,
        prepared: {
          retry: () => Effect.void,
          request: ai.request({ model: model.model, prompt: "Run one tool" }),
          options: {},
          executeTool,
        },
        retry: () => Effect.succeed({ retry: false }),
        recoverContinuation: true,
        recoverOverflow: Effect.succeed(false),
      })
      .pipe(Effect.exit)
    const [stored] = yield* SessionHistory.withParts(
      db,
      yield* db.select().from(SessionMessageTable).where(eq(SessionMessageTable.id, assistantMessageID)).all(),
    )
    return { exit, data: stored?.data, tool: stored && "content" in stored.data ? stored.data.content[0] : undefined }
  })

/** Runs one step whose only tool call ends with `executeTool`, returning the error the call was failed with. */
const failedToolCall = (executeTool: SessionModelRequest.Prepared["executeTool"]) =>
  Effect.gen(function* () {
    const { tool } = yield* oneToolCall(executeTool)
    expect(tool).toMatchObject({ type: "tool", state: { status: "error" } })
    return tool?.type === "tool" && tool.state.status === "error" ? tool.state.error : undefined
  })

// MCP servers return isError text of any size; one such error once produced a multi-million-token prompt.
const oversized = Array.from({ length: ToolOutput.MAX_LINES + 500 }, (_, index) => `error line ${index}`).join("\n")

const expectBounded = (error: { readonly message: string } | undefined) =>
  Effect.gen(function* () {
    const lines = (error?.message ?? "").split("\n")
    expect(lines.slice(0, -1)).toEqual(oversized.split("\n").slice(0, ToolOutput.MAX_LINES))
    const saved = /^\[showing lines 1-2000 of 2500; full error saved to (.+)\]$/.exec(lines.at(-1) ?? "")?.[1]
    expect(saved).toBeDefined()
    expect(path.basename(path.dirname(saved!))).toBe(ToolOutput.DIRECTORY)
    expect(yield* Effect.promise(() => fs.readFile(saved!, "utf8"))).toBe(oversized)
  })

it.effect("bounds a failed tool call's error like output and saves the full text", () =>
  Effect.gen(function* () {
    const error = yield* failedToolCall(() => Effect.fail(new Tool.Error({ message: oversized })))
    expect(error).toMatchObject({ type: "tool.execution" })
    yield* expectBounded(error)
  }),
)

it.effect("bounds the error of a tool call that fails without a tool error", () =>
  Effect.gen(function* () {
    yield* expectBounded(yield* failedToolCall(() => Effect.die(new Error(oversized))))
  }),
)

it.effect("keeps the error of a tool that reports bounding it itself", () =>
  Effect.gen(function* () {
    const error = yield* failedToolCall(() =>
      Effect.fail(new Tool.Error({ message: oversized, metadata: { truncated: true, outputPath: "/saved" } })),
    )
    expect(error?.message).toBe(oversized)
  }),
)

// A Location closes (a server restart or a reload) with every form and permission request still open.
it.effect("leaves a question its Location's close cancelled pending, and ends the step", () =>
  Effect.gen(function* () {
    const { exit, data, tool } = yield* oneToolCall(() => Effect.fail(new QuestionTool.CancelledError()), {
      name: QuestionTool.name,
      locationClosed: true,
    })
    expect(exit).toEqual(Exit.succeed(SessionStep.Outcome.Completed({ needsContinuation: true })))
    expect(data).toMatchObject({ finish: "tool-calls" })
    expect(data).not.toHaveProperty("error")
    expect(tool).toMatchObject({ type: "tool", id: "call-test", state: { status: "running" } })
  }),
)

it.effect("tells the model to call again when its Location closed before a permission request was answered", () =>
  Effect.gen(function* () {
    const { exit, tool } = yield* oneToolCall(() => Effect.fail(new Permission.DeclinedError()), {
      locationClosed: true,
    })
    expect(exit).toEqual(Exit.succeed(SessionStep.Outcome.Completed({ needsContinuation: true })))
    expect(tool).toMatchObject({
      type: "tool",
      state: {
        status: "error",
        error: { type: "aborted", message: SessionPendingInteraction.UNANSWERED_PERMISSION },
      },
    })
  }),
)

it.effect("settles a question the user dismissed while the Location stays open", () =>
  Effect.gen(function* () {
    const { exit, tool } = yield* oneToolCall(() => Effect.fail(new QuestionTool.CancelledError()), {
      name: QuestionTool.name,
    })
    expect(Exit.hasInterrupts(exit)).toBe(true)
    expect(tool).toMatchObject({
      type: "tool",
      state: { status: "error", error: { type: "aborted", message: "The user dismissed this question" } },
    })
  }),
)
