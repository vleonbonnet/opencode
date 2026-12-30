import { describe, expect } from "bun:test"
import { StreamEvent, type Model as AIModel, type TextRequest, ToolFailure } from "@opencode/ai/effect"
import { Messages } from "@opencode/ai/apis"
import { compileHttpRequest } from "@opencode/ai/fork"
import { TestLLM } from "../../../../ai/test/lib/testing"
import { Cause, Deferred, Effect, Exit, Fiber, Option, Schema, type Scope, Stream } from "effect"
import { Agent } from "@opencode/core/agent"
import type { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { Form } from "@opencode/core/form"
import { ID } from "@opencode/core/model"
import { Permission } from "@opencode/core/permission"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { PluginPromise } from "@opencode/core/plugin/promise"
import { Provider } from "@opencode/core/provider"
import { Session } from "@opencode/core/session"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionQuestionWait } from "@opencode/core/session/question-wait"
import { SessionRunner } from "@opencode/core/session/runner/index"
import { Tool } from "@opencode/core/tool"
import { QuestionTool } from "@opencode/core/tool/plugin/question"
import { QuestionBody } from "@opencode/core/tool/plugin/question-body"
import type { Context } from "@opencode/plugin/effect/plugin"
import type { Info as ToolInfo } from "@opencode/schema/tool"
import { Expected } from "../../lib/session-message"
import { permissionLayer } from "../../lib/permission"
import { registerToolPlugin } from "../../lib/tool"
import { host } from "../../plugin/host"
import { languageModel } from "../../../../ai/test/lib/model"

// The upstream layers provide what these effects need. Their service types are local to the upstream file, so the
// hand-off leaves the requirements unchecked, and a missing service fails the test when it runs.
// oxlint-disable-next-line typescript-eslint/no-explicit-any
type Provided = any

/** What these scenarios use of the upstream runner scenario. */
export interface Scenario {
  readonly llm: {
    readonly push: (...responses: ReadonlyArray<Provided>) => Effect.Effect<void>
    readonly gate: TestLLM.TestInterface["gate"]
    readonly wait: TestLLM.TestInterface["wait"]
  }
  readonly admit: (text: string) => Effect.Effect<unknown, unknown, unknown>
  readonly resume: Effect.Effect<unknown, unknown, unknown>
  readonly runPrompt: (text: string) => Effect.Effect<unknown, unknown, unknown>
  readonly requests: ReadonlyArray<TextRequest>
  readonly context: Effect.Effect<ReadonlyArray<unknown>, unknown, unknown>
  readonly bus: Bus.Interface
  /** Each settled execution, with "user" when the user stopped it, as a declined call does. */
  readonly settlements: ReadonlyArray<{ readonly sessionID: Session.ID; readonly reason?: "user" }>
  /** The model the Session's requests resolve to; a scenario may replace it. */
  currentModel: AIModel
  readonly session: Provided
  /** Holds the `echo` tool's calls until released, once COUNT of them run. */
  readonly blockTools: (
    count?: number,
  ) => Effect.Effect<
    { readonly started: Effect.Effect<void>; readonly release: Effect.Effect<void> },
    never,
    Scope.Scope
  >
}

/** The session runner harness of the upstream SessionRunnerLLM tests, which host these. */
export interface Harness {
  readonly scenario: (name: string, body: (s: Scenario) => Generator<Provided, void, Provided>) => void
  readonly transformTools: (
    registry: Tool.Interface,
    tools: Readonly<Record<string, ToolInfo>>,
    options?: Tool.Options,
  ) => Effect.Effect<unknown, unknown, unknown>
  readonly sessionID: Session.ID
  readonly systemTexts: (request: TextRequest) => ReadonlyArray<string>
  /** Stores a Session, a child of PARENTID when given, as the upstream tests do. */
  readonly insertSession: (id: Session.ID, parentID?: Session.ID) => Effect.Effect<void, never, Provided>
}

export const forkTests = ({ scenario, transformTools, sessionID, systemTexts, insertSession }: Harness) =>
  describe("SessionRunnerLLM (fork)", () => {
    scenario("sends plan and build the same tools while each agent's rules decide its calls", function* (s) {
      const agents = yield* Agent.Service
      const plan = Agent.ID.make("plan")
      // Plan wholly denies two write tools that build allows; alone, plan's request would leave them out.
      yield* agents.transform((editor) =>
        editor.update(plan, (agent) => {
          agent.mode = "primary"
          agent.permissions.push(
            { action: "note_write", resource: "*", effect: "deny" },
            { action: "catalog_write", resource: "*", effect: "deny" },
          )
        }),
      )
      const registry = yield* Tool.Service
      const writes: string[] = []
      const writer = (name: string): ToolInfo => ({
        name,
        description: "Write a note",
        input: Schema.Struct({ text: Schema.String }),
        output: Schema.Struct({ text: Schema.String }),
        execute: ({ text }) => Effect.sync(() => (writes.push(text), { output: { text } })),
      })
      yield* transformTools(registry, { note_write: writer("note_write") }, { codemode: false })
      yield* transformTools(registry, { catalog_write: writer("catalog_write") }, { codemode: true })

      yield* s.llm.push(
        TestLLM.toolCall("call-build-note", "note_write", { text: "build" }),
        TestLLM.text("Done", "done"),
      )
      yield* s.runPrompt("Build writes")
      yield* s.bus.publish(SessionEvent.AgentSelected, { sessionID, agent: plan })
      yield* s.llm.push(
        TestLLM.toolCall("call-plan-note", "note_write", { text: "plan" }),
        TestLLM.text("Done", "done"),
      )
      yield* s.runPrompt("Plan writes")

      expect(s.requests).toHaveLength(4)
      const [build, , planned] = s.requests
      expect(build?.tools.map((tool) => tool.name)).toContain("note_write")
      expect(build?.system.map((part) => part.text).join("\n")).toContain("catalog_write")
      // Byte-identical tools and system prompt, and no instruction update: the Code Mode catalog did not change.
      expect(planned?.tools).toEqual(build?.tools)
      expect(planned?.system).toEqual(build?.system)
      expect(systemTexts(planned!)).toEqual([])
      expect(writes).toEqual(["build"])
      expect((yield* s.context).at(-2)).toMatchObject(
        Expected.assistant({}, [
          Expected.failedTool(
            { id: "call-plan-note" },
            { error: { type: "permission.rejected", message: "The plan agent is not permitted to use note_write." } },
          ),
        ]),
      )
    })

    for (const codemode of [false, true]) {
      for (const origin of ["tool", "effect-hook", "promise-hook"] as const) {
        for (const outcome of ["deny", "decline", "feedback"] as const) {
          scenario(`permission outcomes: ${origin} ${outcome} via ${codemode ? "Code Mode" : "direct"}`, function* (s) {
            const registry = yield* Tool.Service
            const hooks = yield* PluginHooks.Service
            const reason = outcome === "feedback" ? "Use staging instead" : "Policy forbids production"
            const check =
              outcome === "decline"
                ? Effect.die(new Permission.DeclinedError())
                : Effect.fail(
                    new Tool.Error({
                      message: reason,
                      error:
                        outcome === "feedback"
                          ? new Permission.CorrectedError({ feedback: reason })
                          : new Permission.BlockedError({
                              permission: "deploy",
                              resources: ["production"],
                              rules: [],
                              reason,
                            }),
                    }),
                  )
            let executed = false
            yield* transformTools(
              registry,
              {
                guarded: {
                  name: "guarded",
                  description: "Exercise a permission outcome",
                  input: Schema.Struct({}),
                  output: Schema.String,
                  execute: () =>
                    (origin === "tool" ? check : Effect.void).pipe(
                      Effect.andThen(
                        Effect.sync(() => {
                          executed = true
                          return { output: "unexpected execution" }
                        }),
                      ),
                    ),
                },
              },
              { codemode },
            )
            if (origin === "effect-hook")
              yield* hooks.register("tool", "execute.before", (event) =>
                event.tool === "guarded" ? check : Effect.void,
              )
            if (origin === "promise-hook") {
              yield* PluginPromise.fromPromise({
                id: "permission-outcome",
                async setup(context) {
                  await context.tool.hook("execute.before", async (event) => {
                    if (event.tool === "guarded")
                      await context.permission.assert({
                        sessionID: event.sessionID,
                        action: "deploy",
                        resources: ["production"],
                      })
                  })
                },
              }).effect(
                host({
                  tool: { ...host().tool, hook: (name, callback) => hooks.register("tool", name, callback) },
                  permission: { ...host().permission, assert: () => check },
                }),
              )
            }
            yield* s.admit("Exercise permission outcome")
            yield* s.llm.push(
              codemode
                ? TestLLM.toolCall("call-guarded", "execute", { code: "return await tools.guarded({})" })
                : TestLLM.toolCall("call-guarded", "guarded", {}),
              TestLLM.text("Done", "done"),
            )
            const exit = yield* s.resume.pipe(Effect.exit)
            expect(executed).toBe(false)
            expect(s.requests).toHaveLength(outcome === "decline" ? 1 : 2)
            expect(userStops(s)).toEqual(outcome === "decline" ? [sessionID] : [])
            if (outcome === "decline") {
              expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
              expect(yield* s.context).toMatchObject([
                Expected.user("Exercise permission outcome"),
                Expected.assistant({}, [
                  Expected.failedTool(
                    { id: "call-guarded" },
                    { error: { type: "aborted", message: "The user declined this tool call" } },
                  ),
                ]),
              ])
            } else {
              expect(Exit.isSuccess(exit)).toBe(true)
              expect(JSON.stringify(yield* s.context)).toContain(reason)
            }
          })
        }
      }
    }

    for (const code of [
      'try { await tools.declined({}) } catch (error) { return "caught" }',
      "return await Promise.allSettled([tools.declined({})])",
      'tools.declined({}); return "not awaited"',
    ]) {
      scenario(`Code Mode cannot swallow a user decline: ${code}`, function* (s) {
        const registry = yield* Tool.Service
        yield* transformTools(
          registry,
          {
            declined: {
              name: "declined",
              description: "User declines approval",
              input: Schema.Struct({}),
              output: Schema.String,
              execute: () => Effect.die(new Permission.DeclinedError()),
            },
          },
          { codemode: true },
        )
        yield* s.admit("Decline inside Code Mode")
        yield* s.llm.push(TestLLM.toolCall("call-declined", "execute", { code }), TestLLM.text("Done", "done"))
        const exit = yield* s.resume.pipe(Effect.exit)
        expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
        expect(s.requests).toHaveLength(1)
        expect(userStops(s)).toEqual([sessionID])
      })
    }

    // A declined call stops the turn as the user's own stop; the step names it before interrupting, so settlement
    // releases the turn instead of reading the interrupt as an unowned teardown and resuming it after a restart.
    scenario("names a decline after an ordinary tool error, wrapped or not, as the user's stop", function* (s) {
      const registry = yield* Tool.Service
      yield* transformTools(
        registry,
        {
          failed: {
            name: "failed",
            description: "Fail normally before the declined call",
            input: Schema.Struct({}),
            output: Schema.Struct({}),
            execute: () => Effect.fail(new Tool.Error({ message: "Ordinary tool failure" })),
          },
          declined: {
            name: "declined",
            description: "Fail because the user declined approval",
            input: Schema.Struct({}),
            output: Schema.Struct({}),
            execute: () => Effect.die(new Permission.DeclinedError()),
          },
          wrapped: {
            name: "wrapped",
            description: "Fail with a decline attached to a tool error",
            input: Schema.Struct({}),
            output: Schema.Struct({}),
            execute: () =>
              Effect.fail(new Tool.Error({ message: "Wrapped decline", error: new Permission.DeclinedError() })),
          },
        },
        { codemode: false },
      )
      yield* s.admit("Call declined")
      yield* s.llm.push(
        TestLLM.toolCalls(
          StreamEvent.toolCall({ id: "call-failed", name: "failed", input: {} }),
          StreamEvent.toolCall({ id: "call-declined", name: "declined", input: {} }),
          StreamEvent.toolCall({ id: "call-wrapped", name: "wrapped", input: {} }),
        ),
      )
      const exit = yield* s.resume.pipe(Effect.exit)
      expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
      expect(userStops(s)).toEqual([sessionID])
    })

    scenario("names a dismissed question as the user's stop", function* (s) {
      const registry = yield* Tool.Service
      yield* transformTools(
        registry,
        {
          question: {
            name: "question",
            description: "Ask the user",
            input: Schema.Struct({}),
            output: Schema.Struct({}),
            execute: () => Effect.die(new QuestionTool.CancelledError()),
          },
        },
        { codemode: false },
      )
      yield* s.admit("Ask then stop")
      yield* s.llm.push(TestLLM.toolCall("call-question", "question", {}), [])
      const run = yield* s.resume.pipe(Effect.exit, Effect.forkChild)
      const exit = yield* Fiber.join(run)
      expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
      expect(userStops(s)).toEqual([sessionID])
    })

    scenario("keeps a progress update's mark and refuses a question that only it explained", function* (s) {
      // The runner's permissions are the Location's; the question's own check is not what this tests.
      yield* registerToolPlugin(QuestionTool.Plugin).pipe(
        Effect.provide(permissionLayer({ assert: () => Effect.void })),
      )
      const reasoning = (id: string, text: string, progress?: true) => [
        StreamEvent.reasoningStart({ id }),
        StreamEvent.reasoningDelta({ id, text }),
        StreamEvent.reasoningEnd({ id, ...(progress ? { progress } : {}) }),
      ]
      yield* s.admit("Ask me")
      yield* s.llm.push(
        TestLLM.toolCalls(
          ...reasoning("reasoning-0", "Checking the thread."),
          ...reasoning("reasoning-1", "Claude writes: the answer is section 5.", true),
          StreamEvent.toolCall({
            id: "call-question",
            name: "question",
            input: { questions: [{ question: "Post it?", header: "Reply", options: [] }] },
          }),
        ),
        TestLLM.text("Done", "done"),
      )
      yield* s.resume
      const [, asked] = yield* s.context
      expect(asked).toMatchObject(
        Expected.assistant({}, [
          { type: "reasoning", text: "Checking the thread." },
          { type: "reasoning", text: "Claude writes: the answer is section 5.", progress: true },
          Expected.failedTool({ id: "call-question" }, { error: { message: QuestionBody.refusal } }),
        ]),
      )
      expect(asked).not.toHaveProperty("content.0.progress")
    })

    // What the question tool shows, and what reaches the model once the user picks "a.ts".
    const questions = [
      { question: "Which file?", header: "File", options: [{ label: "a.ts", description: "The first" }] },
    ]
    const answered = QuestionTool.toModelContent(questions, [["a.ts"]])

    /** The next question form shown for the Session, once it is. */
    const nextForm = (s: Scenario, id: Session.ID = sessionID) =>
      s.bus.subscribe(Form.Event.Created).pipe(
        Stream.filter((event) => event.data.form.sessionID === id),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
        Effect.map((event) => event.data.form),
        Effect.forkScoped({ startImmediately: true }),
      )

    /** The assistant message that made the question call. */
    const askingMessage = (s: Scenario) =>
      s.context.pipe(
        Effect.map(
          (context) =>
            (context as ReadonlyArray<SessionMessage.Info>).find(
              (message) =>
                message.type === "assistant" &&
                message.content.some((part) => part.type === "tool" && part.id === "call-question"),
            )?.id,
        ),
      )

    /** Answer the question again after OpenCode stopped, and check the answer completes the call the model made. */
    const answerAgain = (s: Scenario, drain: Effect.Effect<unknown, unknown, unknown>) =>
      Effect.gen(function* () {
        const forms = yield* Form.Service
        const asked = yield* nextForm(s)
        const resumed = yield* drain.pipe(Effect.forkChild)
        const form = yield* Fiber.join(asked)
        expect(form).toMatchObject({
          title: "Questions",
          metadata: { kind: "question", tool: { messageID: yield* askingMessage(s), id: "call-question" } },
          fields: [{ key: "q0", description: "Which file?" }],
        })
        yield* s.llm.push(TestLLM.text("Using a.ts", "text-after"))
        yield* forms.reply({ id: form.id, answer: { q0: "a.ts" } })
        yield* Fiber.join(resumed)
        const messageID = yield* askingMessage(s)
        expect((yield* s.context).find((message) => (message as SessionMessage.Info).id === messageID)).toMatchObject(
          Expected.assistant({}, [
            Expected.completedTool({ id: "call-question" }, { content: [Expected.text(answered)] }),
          ]),
        )
        expect(s.requests.at(-1)?.messages.at(-1)).toMatchObject({
          role: "tool",
          content: [{ type: "tool-result", id: "call-question", result: { type: "text", value: answered } }],
        })
      })

    scenario("asks a question again after a shutdown stopped it, and the answer completes the call", function* (s) {
      yield* registerToolPlugin(QuestionTool.Plugin).pipe(
        Effect.provide(permissionLayer({ assert: () => Effect.void })),
      )
      const runner = yield* SessionRunner.Service
      yield* s.admit("Ask me")
      yield* s.llm.push(TestLLM.toolCall("call-question", "question", { questions }))
      const asked = yield* nextForm(s)
      const run = yield* runner
        .drain({ sessionID, at: { _tag: "Fresh", forced: true }, interruption: () => "shutdown" })
        .pipe(Effect.forkChild)
      yield* Fiber.join(asked)
      yield* Fiber.interrupt(run)

      // The shutdown fails the Step, but the question stays pending instead of failing as interrupted.
      expect((yield* s.context).slice(0, 2)).toMatchObject([
        Expected.user("Ask me"),
        Expected.assistant({ error: { type: "aborted", message: "Step interrupted" } }, [
          { type: "tool", id: "call-question", state: { status: "running" } },
        ]),
      ])
      expect(s.requests).toHaveLength(1)

      yield* answerAgain(s, runner.drain({ sessionID, at: { _tag: "Fresh", forced: true } }))
      expect(s.requests).toHaveLength(2)
    })

    scenario("asks a question again after the server died while it waited for the answer", function* (s) {
      yield* registerToolPlugin(QuestionTool.Plugin).pipe(
        Effect.provide(permissionLayer({ assert: () => Effect.void })),
      )
      yield* s.llm.push(TestLLM.text("Hello", "text-before"))
      yield* s.runPrompt("Ask me")
      // What a server that died while the question waited leaves: the call running, and the Step never ended.
      const assistantMessageID = SessionMessage.ID.create()
      yield* s.bus.publish(SessionEvent.Step.Started, {
        sessionID,
        assistantMessageID,
        agent: Agent.ID.make("build"),
        model: { id: ID.make("fake-model"), providerID: Provider.ID.make("fake") },
        started: 0,
      })
      yield* s.bus.publish(SessionEvent.Tool.Input.Started, {
        sessionID,
        assistantMessageID,
        id: "call-question",
        name: "question",
      })
      yield* s.bus.publish(SessionEvent.Tool.Input.Ended, {
        sessionID,
        assistantMessageID,
        id: "call-question",
        text: JSON.stringify({ questions }),
      })
      yield* s.bus.publish(SessionEvent.Tool.Called, {
        sessionID,
        assistantMessageID,
        id: "call-question",
        input: { questions },
        executed: false,
      })

      yield* answerAgain(s, s.resume)
      expect(s.requests).toHaveLength(2)
    })

    scenario("ends the turn when the user dismisses a question asked again", function* (s) {
      yield* registerToolPlugin(QuestionTool.Plugin).pipe(
        Effect.provide(permissionLayer({ assert: () => Effect.void })),
      )
      const forms = yield* Form.Service
      const runner = yield* SessionRunner.Service
      yield* s.admit("Ask me")
      yield* s.llm.push(TestLLM.toolCall("call-question", "question", { questions }))
      const first = yield* nextForm(s)
      const run = yield* runner
        .drain({ sessionID, at: { _tag: "Fresh", forced: true }, interruption: () => "shutdown" })
        .pipe(Effect.forkChild)
      yield* Fiber.join(first)
      yield* Fiber.interrupt(run)

      const again = yield* nextForm(s)
      const resumed = yield* s.resume.pipe(Effect.exit, Effect.forkChild)
      yield* forms.cancel((yield* Fiber.join(again)).id)
      const exit = yield* Fiber.join(resumed)
      expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
      expect(userStops(s)).toEqual([sessionID])
      expect(s.requests).toHaveLength(1)
      expect((yield* s.context).slice(0, 2)).toMatchObject([
        Expected.user("Ask me"),
        Expected.assistant({}, [
          Expected.failedTool(
            { id: "call-question" },
            { error: { type: "aborted", message: "The user dismissed this question" } },
          ),
        ]),
      ])
    })

    /** Whether the Session's only open work is waiting for the user's answer to a question. */
    const waitsOnQuestion = (id: Session.ID = sessionID) =>
      Effect.gen(function* () {
        const database = yield* Database.Service
        return yield* SessionQuestionWait.waitsOnQuestion(database.db, id)
      })

    /** The end of the Session's next model response, once it ends. */
    const nextStreamed = (s: Scenario, id: Session.ID = sessionID) =>
      s.bus.subscribe(SessionEvent.Step.Streamed).pipe(
        Stream.filter((event) => event.data.sessionID === id),
        Stream.runHead,
        Effect.forkScoped({ startImmediately: true }),
      )

    const questionCall = StreamEvent.toolCall({ id: "call-question", name: "question", input: { questions } })

    scenario("marks a Session that only waits on a question, until the user answers it", function* (s) {
      yield* registerToolPlugin(QuestionTool.Plugin).pipe(
        Effect.provide(permissionLayer({ assert: () => Effect.void })),
      )
      const forms = yield* Form.Service
      yield* s.admit("Ask me")
      yield* s.llm.push(TestLLM.toolCalls(questionCall), TestLLM.text("Using a.ts", "text-after"))
      const asked = yield* nextForm(s)
      const streamed = yield* nextStreamed(s)
      const run = yield* s.resume.pipe(Effect.forkChild)
      const form = yield* Fiber.join(asked)
      yield* Fiber.join(streamed)
      expect(yield* waitsOnQuestion()).toBe(true)

      // The answer sends the next request: the Session works again.
      const gate = yield* s.llm.gate()
      yield* forms.reply({ id: form.id, answer: { q0: "a.ts" } })
      yield* gate.started
      expect(yield* waitsOnQuestion()).toBe(false)
      yield* gate.release
      yield* Fiber.join(run)
      expect(yield* waitsOnQuestion()).toBe(false)
    })

    scenario("marks a Session only once the other call beside its question has ended", function* (s) {
      yield* registerToolPlugin(QuestionTool.Plugin).pipe(
        Effect.provide(permissionLayer({ assert: () => Effect.void })),
      )
      const forms = yield* Form.Service
      const tools = yield* s.blockTools()
      yield* s.admit("Ask me while you echo")
      yield* s.llm.push(
        TestLLM.toolCalls(
          questionCall,
          StreamEvent.toolCall({ id: "call-echo", name: "echo", input: { text: "slow" } }),
        ),
        TestLLM.text("Using a.ts", "text-after"),
      )
      const asked = yield* nextForm(s)
      const streamed = yield* nextStreamed(s)
      const echoed = yield* s.bus.subscribe(SessionEvent.Tool.Success).pipe(
        Stream.filter((event) => event.data.id === "call-echo"),
        Stream.runHead,
        Effect.forkScoped({ startImmediately: true }),
      )
      const run = yield* s.resume.pipe(Effect.forkChild)
      const form = yield* Fiber.join(asked)
      yield* Fiber.join(streamed)
      yield* tools.started
      expect(yield* waitsOnQuestion()).toBe(false)

      yield* tools.release
      yield* Fiber.join(echoed)
      expect(yield* waitsOnQuestion()).toBe(true)
      yield* forms.reply({ id: form.id, answer: { q0: "a.ts" } })
      yield* Fiber.join(run)
    })

    scenario("does not mark a Session whose model response still streams", function* (s) {
      yield* registerToolPlugin(QuestionTool.Plugin).pipe(
        Effect.provide(permissionLayer({ assert: () => Effect.void })),
      )
      yield* s.admit("Ask me")
      // The question is on screen while the provider still sends the response.
      yield* s.llm.push(TestLLM.hangAfter(questionCall))
      const asked = yield* nextForm(s)
      const run = yield* s.resume.pipe(Effect.exit, Effect.forkChild)
      yield* Fiber.join(asked)
      expect(yield* waitsOnQuestion()).toBe(false)
      yield* s.session.interrupt(sessionID)
      yield* Fiber.join(run)
    })

    scenario("does not mark a Session whose other call waits on a permission request", function* (s) {
      yield* registerToolPlugin(QuestionTool.Plugin).pipe(
        Effect.provide(permissionLayer({ assert: () => Effect.void })),
      )
      // A tool that asks before it acts, and whose request the user has not answered.
      const requested = yield* Deferred.make<void>()
      yield* registerToolPlugin(guarded).pipe(
        Effect.provide(
          permissionLayer({ assert: () => Deferred.succeed(requested, undefined).pipe(Effect.andThen(Effect.never)) }),
        ),
      )
      yield* s.admit("Ask me, then write")
      yield* s.llm.push(
        TestLLM.toolCalls(questionCall, StreamEvent.toolCall({ id: "call-guarded", name: "guarded", input: {} })),
      )
      const asked = yield* nextForm(s)
      const streamed = yield* nextStreamed(s)
      const run = yield* s.resume.pipe(Effect.exit, Effect.forkChild)
      yield* Fiber.join(asked)
      yield* Fiber.join(streamed)
      yield* Deferred.await(requested)
      expect(yield* waitsOnQuestion()).toBe(false)
      yield* s.session.interrupt(sessionID)
      yield* Fiber.join(run)
    })

    scenario("does not mark a Session whose question call waits on its permission request", function* (s) {
      const requested = yield* Deferred.make<void>()
      yield* registerToolPlugin(QuestionTool.Plugin).pipe(
        Effect.provide(
          permissionLayer({ assert: () => Deferred.succeed(requested, undefined).pipe(Effect.andThen(Effect.never)) }),
        ),
      )
      yield* s.admit("Ask me")
      yield* s.llm.push(TestLLM.toolCalls(questionCall))
      const streamed = yield* nextStreamed(s)
      const run = yield* s.resume.pipe(Effect.exit, Effect.forkChild)
      yield* Fiber.join(streamed)
      yield* Deferred.await(requested)
      expect(yield* waitsOnQuestion()).toBe(false)
      yield* s.session.interrupt(sessionID)
      yield* Fiber.join(run)
    })

    scenario("marks a subagent waiting on a question on its own, while its parent works", function* (s) {
      yield* registerToolPlugin(QuestionTool.Plugin).pipe(
        Effect.provide(permissionLayer({ assert: () => Effect.void })),
      )
      // A subagent runs in the background: its parent keeps working, here on a request still in flight.
      yield* s.admit("Work")
      yield* s.llm.push(TestLLM.hangAfter())
      const parent = yield* s.resume.pipe(Effect.exit, Effect.forkChild)
      yield* s.llm.wait(1)
      // Stored as a child, as Session.create would, without the folder it checks on disk.
      const child = { id: Session.ID.make("ses_runner_waiting_child") }
      yield* insertSession(child.id, sessionID)
      yield* s.session.prompt({ sessionID: child.id, text: "Ask me", resume: false })
      yield* s.llm.push(TestLLM.toolCalls(questionCall))
      const asked = yield* nextForm(s, child.id)
      const streamed = yield* nextStreamed(s, child.id)
      const run = yield* s.session.resume(child.id).pipe(Effect.exit, Effect.forkChild)
      yield* Fiber.join(asked)
      yield* Fiber.join(streamed)
      expect(yield* waitsOnQuestion(child.id)).toBe(true)
      expect(yield* waitsOnQuestion(sessionID)).toBe(false)
      yield* s.session.interrupt(child.id)
      yield* s.session.interrupt(sessionID)
      yield* Fiber.join(run)
      yield* Fiber.join(parent)
    })

    // A Claude model on a route that takes tool changes in place, as `supportsToolUpdates` configures it.
    const inline = languageModel({
      id: "claude-opus-5-5",
      provider: "fake",
      api: Messages.with({ baseURL: "https://api.anthropic.test/v1" }),
      capabilities: { tools: { updates: ["add", "remove", "replace"] } },
    })
    const lookup = (description: string): ToolInfo => ({
      name: "lookup",
      description,
      input: Schema.Struct({ text: Schema.String }),
      output: Schema.String,
      execute: () => Effect.succeed({ output: "found" }),
    })
    const V1 = "Look something up"
    const V2 = "Look something up. Each lookup may carry a Markdown body."
    /** Each message of a request: its role, or the tools a change defines and withdraws. */
    const shape = (request: TextRequest) =>
      request.messages.map((message) =>
        message.role === "system" && message.tools
          ? `tools ${message.tools.add.map((tool) => `+${tool.name}: ${"description" in tool ? tool.description : ""}`).join(", ")}${message.tools.remove.map((name) => ` -${name}`).join("")}`
          : message.role,
      )
    const lookups = (request: TextRequest) =>
      request.tools.flatMap((tool) => (tool.name === "lookup" && "description" in tool ? [tool.description] : []))
    const body = (request: TextRequest) =>
      Effect.map(compileHttpRequest(request, { authenticate: false }), (compiled) => JSON.parse(compiled.body ?? "{}"))

    scenario(
      "sends a changed direct tool in place, after the user message, and again in every later request",
      function* (s) {
        s.currentModel = inline
        const registry = yield* Tool.Service
        yield* transformTools(registry, { lookup: lookup(V1) }, { codemode: false })
        yield* s.llm.push(TestLLM.text("One", "text-one"))
        yield* s.runPrompt("First")
        // An upgrade or a plugin redefines the tool.
        yield* transformTools(registry, { lookup: lookup(V2) }, { codemode: false })
        yield* s.llm.push(TestLLM.text("Two", "text-two"))
        yield* s.runPrompt("Second")
        yield* s.llm.push(TestLLM.text("Three", "text-three"))
        yield* s.runPrompt("Third")

        const [one, two, three] = s.requests
        expect(lookups(one!)).toEqual([V1])
        expect(two!.tools).toEqual(one!.tools)
        expect(three!.tools).toEqual(one!.tools)
        expect(shape(two!)).toEqual(["user", "assistant", "user", `tools +lookup: ${V2}`])
        expect(shape(three!)).toEqual(["user", "assistant", "user", `tools +lookup: ${V2}`, "assistant", "user"])
        // Byte for byte on the wire: the third request starts with everything the second sent.
        const [second, third] = [yield* body(two!), yield* body(three!)]
        expect(third.tools).toEqual(second.tools)
        const withoutMarkers = (messages: ReadonlyArray<{ content: ReadonlyArray<Record<string, unknown>> }>) =>
          messages.map((message) => ({
            ...message,
            content: message.content.map(({ cache_control: _marker, ...block }) => block),
          }))
        expect(withoutMarkers(third.messages.slice(0, second.messages.length))).toEqual(withoutMarkers(second.messages))
        expect(second.messages.at(-1)).toMatchObject({
          role: "system",
          content: [{ type: "tool_addition", tool: { definition: { name: "lookup", description: V2 } } }],
        })
      },
    )

    scenario("lists the current tools again once a compaction rewrote the history", function* (s) {
      s.currentModel = inline
      const registry = yield* Tool.Service
      yield* transformTools(registry, { lookup: lookup(V1) }, { codemode: false })
      yield* s.llm.push(TestLLM.text("One", "text-one"))
      yield* s.runPrompt("First")
      yield* transformTools(registry, { lookup: lookup(V2) }, { codemode: false })
      yield* s.llm.push(TestLLM.text("Two", "text-two"))
      yield* s.runPrompt("Second")
      yield* s.llm.push(TestLLM.text("## Objective\n- summary", "summary"))
      yield* s.session.compact({ sessionID })
      yield* s.resume
      yield* s.llm.push(TestLLM.text("Three", "text-three"))
      yield* s.runPrompt("Third")

      const [one, , summary, after] = s.requests
      // The summary request shares the Session's prefix: the declared tools and the change in place.
      expect(summary!.tools).toEqual(one!.tools)
      expect(shape(summary!)).toContain(`tools +lookup: ${V2}`)
      expect(lookups(after!)).toEqual([V2])
      expect(shape(after!).some((line) => line.startsWith("tools"))).toBe(false)
    })

    scenario("sends the current tools, as before, on a route that cannot change them in place", function* (s) {
      s.currentModel = languageModel({
        id: "claude-opus-5-5",
        provider: "fake",
        api: Messages.with({ baseURL: "https://api.anthropic.test/v1" }),
      })
      const registry = yield* Tool.Service
      yield* transformTools(registry, { lookup: lookup(V1) }, { codemode: false })
      yield* s.llm.push(TestLLM.text("One", "text-one"))
      yield* s.runPrompt("First")
      yield* transformTools(registry, { lookup: lookup(V2) }, { codemode: false })
      yield* s.llm.push(TestLLM.text("Two", "text-two"))
      yield* s.runPrompt("Second")

      const [, two] = s.requests
      expect(lookups(two!)).toEqual([V2])
      expect(shape(two!)).toEqual(["user", "assistant", "user"])
    })
  })

/** A tool that asks for the user's permission before it acts. */
const guarded = {
  id: "test.guarded",
  effect: Effect.fn(function* (ctx: Context) {
    const permission = yield* Permission.Service
    yield* ctx.tool
      .transform((editor) =>
        editor.add({
          name: "guarded",
          options: { codemode: false },
          description: "Write a file",
          input: Schema.Struct({}),
          output: Schema.String,
          execute: (_input, context) =>
            permission.assert({ action: "guarded", resources: ["*"], ...Permission.invocation(context) }).pipe(
              Effect.mapError((error) => new ToolFailure({ message: "Permission denied: guarded", error })),
              Effect.as({ output: "written", content: "written" }),
            ),
        }),
      )
      .pipe(Effect.orDie)
  }),
}

// The Sessions whose execution settled as the user's stop, in order.
const userStops = (s: Scenario) =>
  s.settlements.filter((settlement) => settlement.reason === "user").map((settlement) => settlement.sessionID)
