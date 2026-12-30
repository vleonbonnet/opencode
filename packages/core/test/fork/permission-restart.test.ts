// What the model reads about a permission request that OpenCode's restart cut before the user answered it, on each path
// a request can be asked: a direct call, a call in a Code Mode program and the program's own host functions (fetch,
// Bun.file, agent()), a plugin hook, parallel calls, a subagent's call, and the question tool's own request. Server 1
// asks and stops with the request pending; server 2 resumes the turn, and the model must read that the Location shut down,
// never that the user declined. The last tests check that the user's own plain rejection of a host function's request
// ends the program as a nested call's does, uncaught.
import { describe, expect } from "bun:test"
import path from "path"
import { Context, Effect, Exit, Layer, Schedule, Schema, Scope } from "effect"
import type { ChildProcess } from "effect/process"
import { AI, StreamEvent } from "@opencode/ai/effect"
import { ChatCompletions } from "@opencode/ai/apis"
import { TestLLM } from "../../../ai/test/lib/testing"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNodePlatform } from "@opencode/core/effect/app-node-platform"
import { Environment } from "@opencode/core/environment/index"
import { Flag } from "@opencode/core/flag"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Model } from "@opencode/core/model"
import { Permission } from "@opencode/core/permission"
import { PersistentPty } from "@opencode/core/persistent-pty"
import { Plugin } from "@opencode/core/plugin"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionRestart } from "@opencode/core/session/execution/restart"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { Shell } from "@opencode/core/shell"
import { Tool } from "@opencode/core/tool"
import { QuestionTool } from "@opencode/core/tool/plugin/question"
import { SubagentTool } from "@opencode/core/tool/plugin/subagent"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { fakeDaemon } from "../fixture/persistent-pty-daemon"
import { recordingEnvironmentLayer } from "../fixture/environment"
import { tempGlobalLayer } from "../fixture/global"
import { offlineModels } from "../fixture/models"
import { tmpdirScoped } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"
import { languageModel } from "../../../ai/test/lib/model"

const it = testEffect(tempGlobalLayer)

const model = SessionRunnerModel.node.replace(
  Layer.succeed(SessionRunnerModel.Service, {
    select: (session) => Effect.fail(new SessionRunnerModel.ModelNotSelectedError({ sessionID: session.id })),
    resolve: () =>
      Effect.succeed(
        SessionRunnerModel.resolved(
          languageModel({
            id: "restart",
            provider: "test",
            api: ChatCompletions.with({ baseURL: "https://api.openai.com/v1", metadataKey: "openai" }),
          }),
          {
            capabilities: { tools: true, input: ["text"], output: ["text"] },
            cost: [],
            limit: { context: 200_000, output: 32_000 },
          },
        ),
      ),
  }),
)

type Services = ReturnType<LocationServiceMap.Interface["get"]>
type TextRequest = Parameters<TestLLM.Responder>[0]

// Everything both servers share, and a server: the whole app with the real permission service and FLAGS, torn down
// when its scope closes.
const makeWorld = (flags?: string) =>
  Effect.gen(function* () {
    const daemon = yield* fakeDaemon()
    const root = (yield* tmpdirScoped()).path
    const data = path.join(root, "data")
    const global = Global.layerWith({
      data,
      cache: path.join(root, "cache"),
      config: path.join(root, "config"),
      state: path.join(root, "state"),
      tmp: path.join(root, "tmp"),
      bin: path.join(root, "cache", "bin"),
      log: path.join(data, "log"),
      repos: path.join(data, "repos"),
    })
    const database = yield* Layer.build(Database.layer())
    const llm = yield* Layer.build(TestLLM.layer({ fallback: TestLLM.text("Done", "done") }))
    const project = (yield* tmpdirScoped()).path
    const spawns: ChildProcess.Command[] = []
    const location = { directory: AbsolutePath.make(project) }
    // Boots a server with the asking tools and the plugin hooks registered for the project's Location.
    const boot = Effect.fnUntraced(function* () {
      const scope = yield* Scope.make()
      const app = yield* Layer.buildWithScope(
        Layer.provide(
          AppNodeBuilder.build(
            LayerNode.group([
              PersistentPty.node,
              Shell.daemonNode,
              Session.node,
              LocationServiceMap.node,
              SessionRestart.node,
              Bus.node,
            ]),
            [
              Global.node.replace(global),
              Database.node.replace(Layer.succeedContext(database)),
              LayerNodePlatform.aiClient.replace(Layer.succeedContext(Context.pick(AI.Service)(llm))),
              PersistentPty.node.replace(PersistentPty.configured(daemon.options)),
              Environment.node.replace(recordingEnvironmentLayer(spawns)),
              Watcher.node.replace(Watcher.configured({ enabled: false })),
              offlineModels,
              model,
            ],
          ),
          Layer.succeed(Flag.Overrides, flags),
        ),
        scope,
      )
      const services = Context.get(app, LocationServiceMap.Service).get(location)
      yield* Plugin.Service.use((plugins) => plugins.awaitActivation).pipe(Effect.provide(services))
      yield* register(services, scope)
      const replies: Array<typeof Permission.Event.Replied.Type.data> = []
      // Kept until the bus closes with the server, so it hears what the closing Location replies.
      yield* Bus.Service.use((bus) =>
        bus.listen((event) =>
          Effect.sync(() => {
            if (event.type === Permission.Event.Replied.type)
              replies.push(event.data as typeof Permission.Event.Replied.Type.data)
          }),
        ),
      ).pipe(Effect.provide(Context.pick(Bus.Service)(app)))
      return { scope, app, services, replies, sessions: Context.get(app, Session.Service) }
    })
    return { llm: Context.get(llm, TestLLM.Test), location, boot }
  })

// `probe` asks for the action `probe` itself, as a built-in tool does; `probe_nested` is the same tool for Code Mode
// programs; `hooked` and `hooked_nested` ask nothing, and a plugin's execute.before hook asks for them, as the anvil and
// reynard plugins do through the plugin host, which hands a plain rejection on unchanged
// (test/plugin/permission-assert.test.ts). A plugin's evaluate hook makes `probe` ask, and the requests of Code Mode's
// host functions (fetch, Bun.file, agent() with `explore`) and of the question tool itself.
const register = (services: Services, scope: Scope.Scope) =>
  Effect.gen(function* () {
    const permission = yield* Permission.Service
    const probe = (context: Tool.Context) =>
      permission.assert({ ...Permission.invocation(context), action: "probe", resources: ["*"] }).pipe(
        Effect.mapError((error) => new Tool.Error({ message: error.message, error })),
        Effect.as({ content: "probed" }),
      )
    yield* Tool.Service.use((tools) =>
      tools.transform((editor) => {
        editor.add({
          name: "probe",
          description: "Asks for the probe permission.",
          input: Schema.Struct({}),
          options: { codemode: false },
          execute: (_input, context) => probe(context),
        })
        editor.add({
          name: "probe_nested",
          description: "Asks for the probe permission, inside Code Mode.",
          input: Schema.Struct({}),
          execute: (_input, context) => probe(context),
        })
        editor.add({
          name: "hooked",
          description: "A plugin asks before it runs.",
          input: Schema.Struct({}),
          options: { codemode: false },
          execute: () => Effect.succeed({ content: "hooked" }),
        })
        editor.add({
          name: "hooked_nested",
          description: "A plugin asks before it runs, inside Code Mode.",
          input: Schema.Struct({}),
          execute: () => Effect.succeed({ content: "hooked" }),
        })
      }),
    )
    const hooks = yield* PluginHooks.Service
    yield* hooks.register("tool", "execute.before", (event) =>
      event.tool === "hooked" || event.tool === "hooked_nested"
        ? permission
            .assert({
              sessionID: event.sessionID,
              agent: event.agent,
              source: { type: "tool", messageID: event.messageID, id: event.id },
              action: "probe",
              resources: ["*"],
            })
            .pipe(Effect.mapError((error) => new Tool.Error({ message: error.message, error })))
        : Effect.void,
    )
    yield* hooks.register("permission", "evaluate", (event) =>
      Effect.sync(() => {
        if (["probe", "question", "webfetch", "read"].includes(event.action)) event.effect = "ask"
        // Starting `explore` asks; the subagent test's `general` child starts unasked.
        if (event.action === "subagent" && event.resources.includes("explore")) event.effect = "ask"
      }),
    )
  }).pipe(Effect.provide(services), Scope.provide(scope))

const pending = (services: Services, count: number) =>
  Effect.gen(function* () {
    const permission = yield* Permission.Service
    while ((yield* permission.list()).length < count) yield* Effect.sleep(5)
    return yield* permission.list()
  }).pipe(Effect.provide(services))

const toolParts = (sessions: Session.Interface, sessionID: Session.ID) =>
  sessions
    .context(sessionID)
    .pipe(
      Effect.map((messages) =>
        messages.flatMap((message) =>
          message.type === "assistant" ? message.content.filter((part) => part.type === "tool") : [],
        ),
      ),
    )

const text = (request: TextRequest) => JSON.stringify(request.messages)

// Not "aborted", which is a user's own stop.
const unanswered = {
  status: "error",
  error: { type: "tool.interrupted", message: new Permission.CancelledError().message },
}

// Upstream hands a request cut inside a Code Mode program to the program as an error it can catch (#71748), so the
// program's call completes with that error.
const cutInProgram = {
  status: "completed",
  content: [{ type: "text", text: expect.stringContaining(new Permission.CancelledError().message) }],
}

/**
 * Runs a turn whose first model request makes CALLS, stops server 1 once COUNT permission requests are pending, as a
 * restart does, and on server 2 tells the agent to continue. Returns both servers' replied events, the stored calls and
 * the requests the model got after the restart.
 */
const restart = (
  calls: () => TestLLM.Response,
  count: number,
  options: {
    readonly respond?: (request: TextRequest) => TestLLM.Response | undefined
    readonly wait?: boolean
    readonly flags?: string
  } = {},
) =>
  Effect.gen(function* () {
    const { llm, location, boot } = yield* makeWorld(options.flags)
    let first = true
    yield* llm.serve((request) => {
      const answer = options.respond?.(request)
      if (answer !== undefined) return answer
      if (first && request.tools.some((tool) => tool.name === "probe")) {
        first = false
        return calls()
      }
      return TestLLM.text("Done", "done")
    })
    const one = yield* boot()
    const session = yield* one.sessions.create({
      location,
      agent: Agent.ID.make("build"),
      model: Model.Ref.make({ id: Model.ID.make("restart"), providerID: Provider.ID.make("test") }),
    })
    yield* one.sessions.prompt({ sessionID: session.id, text: "run it" })
    const asked = yield* pending(one.services, count)
    const before = (yield* llm.requests()).length

    // A graceful restart: the service hands its processes over, and its Locations close.
    expect(yield* Context.get(one.app, PersistentPty.Service).handoff()).not.toBeNull()
    yield* Scope.close(one.scope, Exit.void)

    const two = yield* boot()
    yield* Effect.addFinalizer(() => Scope.close(two.scope, Exit.void))
    yield* Context.get(two.app, SessionRestart.Service).resumeSuspendedSessions
    // The user tells the agent to go on, as after any restart.
    if (options.wait !== false) {
      yield* two.sessions.prompt({ sessionID: session.id, text: "continue" })
      yield* two.sessions.wait(session.id)
    }
    return {
      llm,
      session,
      asked,
      one,
      two,
      parts: yield* toolParts(two.sessions, session.id),
      // What the model read once server 2 resumed the turn.
      after: (yield* llm.requests()).slice(before),
    }
  })

describe("a permission request OpenCode's restart cut before the user answered", () => {
  it.live(
    "a direct call tells the model nobody answered, and the request was rejected because its Location closed",
    () =>
      Effect.gen(function* () {
        const result = yield* restart(() => TestLLM.toolCall("call-probe", "probe", {}), 1)
        expect(result.one.replies).toEqual([
          { sessionID: result.session.id, requestID: result.asked[0]!.id, cause: "closed", reply: "reject" },
        ])
        expect(result.parts).toMatchObject([{ id: "call-probe", state: unanswered }])
        expect(result.after.map(text).join()).toContain(new Permission.CancelledError().message)
        expect(result.after.map(text).join()).not.toContain("declined")
      }),
    30_000,
  )

  it.live(
    "a call in a Code Mode program tells the model nobody answered",
    () =>
      Effect.gen(function* () {
        const result = yield* restart(
          () => TestLLM.toolCall("call-execute", "execute", { code: "return await tools.probe_nested({})" }),
          1,
        )
        expect(result.one.replies).toMatchObject([{ cause: "closed", reply: "reject" }])
        expect(result.parts).toMatchObject([{ id: "call-execute", state: cutInProgram }])
        expect(result.after.map(text).join()).toContain(new Permission.CancelledError().message)
        expect(result.after.map(text).join()).not.toContain("declined")
      }),
    30_000,
  )

  it.live(
    "a request a plugin hook asked before the call tells the model nobody answered",
    () =>
      Effect.gen(function* () {
        const result = yield* restart(() => TestLLM.toolCall("call-hooked", "hooked", {}), 1)
        expect(result.one.replies).toMatchObject([{ cause: "closed", reply: "reject" }])
        expect(result.parts).toMatchObject([{ id: "call-hooked", state: unanswered }])
        expect(result.after.map(text).join()).toContain(new Permission.CancelledError().message)
        expect(result.after.map(text).join()).not.toContain("declined")
      }),
    30_000,
  )

  it.live(
    "a request a plugin hook asked for a call in a Code Mode program tells the model nobody answered",
    () =>
      Effect.gen(function* () {
        const result = yield* restart(
          () => TestLLM.toolCall("call-execute", "execute", { code: "return await tools.hooked_nested({})" }),
          1,
        )
        expect(result.one.replies).toMatchObject([{ cause: "closed", reply: "reject" }])
        expect(result.parts).toMatchObject([{ id: "call-execute", state: cutInProgram }])
        expect(result.after.map(text).join()).toContain(new Permission.CancelledError().message)
        expect(result.after.map(text).join()).not.toContain("declined")
      }),
    30_000,
  )

  it.live(
    "a Code Mode program's fetch tells the model nobody answered",
    () =>
      Effect.gen(function* () {
        const result = yield* restart(
          () =>
            TestLLM.toolCall("call-execute", "execute", {
              code: 'return await (await fetch("https://example.invalid/page")).text()',
            }),
          1,
        )
        expect(result.asked).toMatchObject([{ action: "webfetch" }])
        expect(result.one.replies).toMatchObject([{ cause: "closed", reply: "reject" }])
        expect(result.parts).toMatchObject([{ id: "call-execute", state: cutInProgram }])
        expect(result.after.map(text).join()).toContain(new Permission.CancelledError().message)
        expect(result.after.map(text).join()).not.toContain("declined")
      }),
    30_000,
  )

  it.live(
    "a Bun file read in a full Code Mode program tells the model nobody answered",
    () =>
      Effect.gen(function* () {
        const result = yield* restart(
          () => TestLLM.toolCall("call-execute", "execute", { code: 'return await Bun.file("note.txt").text()' }),
          1,
          { flags: "full_codemode" },
        )
        expect(result.asked).toMatchObject([{ action: "read" }])
        expect(result.one.replies).toMatchObject([{ cause: "closed", reply: "reject" }])
        expect(result.after.map(text).join()).toContain(new Permission.CancelledError().message)
        expect(result.after.map(text).join()).not.toContain("declined")
      }),
    30_000,
  )

  it.live(
    "a call in a full Code Mode program tells the model nobody answered",
    () =>
      Effect.gen(function* () {
        const result = yield* restart(
          () => TestLLM.toolCall("call-execute", "execute", { code: "return await tools.probe_nested({})" }),
          1,
          { flags: "full_codemode" },
        )
        expect(result.one.replies).toMatchObject([{ cause: "closed", reply: "reject" }])
        expect(result.after.map(text).join()).toContain(new Permission.CancelledError().message)
        expect(result.after.map(text).join()).not.toContain("declined")
      }),
    30_000,
  )

  it.live(
    "a Code Mode program's agent() tells the model nobody answered",
    () =>
      Effect.gen(function* () {
        const result = yield* restart(
          () =>
            TestLLM.toolCall("call-execute", "execute", {
              code: 'return await agent("review the probe", { agent: "explore" })',
            }),
          1,
          { flags: "codemode_agents" },
        )
        expect(result.asked).toMatchObject([{ action: "subagent" }])
        expect(result.one.replies).toMatchObject([{ cause: "closed", reply: "reject" }])
        expect(result.parts).toMatchObject([{ id: "call-execute", state: cutInProgram }])
        expect(result.after.map(text).join()).toContain(new Permission.CancelledError().message)
        expect(result.after.map(text).join()).not.toContain("declined")
      }),
    30_000,
  )

  it.live(
    "parallel calls of one message each tell the model nobody answered",
    () =>
      Effect.gen(function* () {
        const result = yield* restart(
          () =>
            TestLLM.toolCalls(
              StreamEvent.toolCall({ id: "call-a", name: "probe", input: {} }),
              StreamEvent.toolCall({ id: "call-b", name: "probe", input: {} }),
            ),
          2,
        )
        expect(result.one.replies).toMatchObject([
          { cause: "closed", reply: "reject" },
          { cause: "closed", reply: "reject" },
        ])
        expect(result.parts).toMatchObject([
          { id: "call-a", state: unanswered },
          { id: "call-b", state: unanswered },
        ])
        expect(result.after.map(text).join()).toContain(new Permission.CancelledError().message)
        expect(result.after.map(text).join()).not.toContain("declined")
      }),
    30_000,
  )

  it.live(
    "a subagent's call tells the subagent nobody answered, and its parent reads no rejection",
    () =>
      Effect.gen(function* () {
        let probed = false
        const result = yield* restart(
          () =>
            TestLLM.toolCall("call-subagent", SubagentTool.name, {
              agent: "general",
              description: "probe child",
              prompt: "probe as the child",
            }),
          1,
          {
            // The child's own turns: the only requests with the tools that tell the child's task.
            respond: (request) => {
              const child = text(request)
              if (!request.tools.some((tool) => tool.name === "probe") || !child.includes("probe as the child"))
                return undefined
              if (child.includes("run it")) return undefined
              if (probed) return TestLLM.text("Child done", "child-done")
              probed = true
              return TestLLM.toolCall("call-child-probe", "probe", {})
            },
          },
        )
        expect(result.one.replies).toMatchObject([{ cause: "closed", reply: "reject" }])
        const childID = result.asked[0]!.sessionID
        expect(childID).not.toBe(result.session.id)
        // The resumed child ends its turn, then reports to its parent.
        yield* result.two.sessions.wait(childID)
        expect(yield* toolParts(result.two.sessions, childID)).toMatchObject([
          { id: "call-child-probe", state: unanswered },
        ])
        const all = (yield* result.llm.requests()).map(text).join()
        expect(all).not.toContain("declined")
        // The resumed child read that nobody answered; its parent got the child's report.
        const childRequests = (yield* result.llm.requests()).map(text).filter((item) => !item.includes("run it"))
        expect(childRequests.at(-1)).toContain(new Permission.CancelledError().message)
        // The report reaches the parent once the child's job sees it idle.
        const reported = yield* result.two.sessions.context(result.session.id).pipe(
          Effect.filterOrFail((messages) =>
            messages.some((message) => message.type === "synthetic" && message.text.includes("Child done")),
          ),
          Effect.retry({ times: 100, schedule: Schedule.spaced("50 millis") }),
          Effect.option,
        )
        expect(reported._tag).toBe("Some")
      }),
    30_000,
  )

  it.live(
    "a question whose own permission request was pending is asked again, its call kept",
    () =>
      Effect.gen(function* () {
        const result = yield* restart(
          () =>
            TestLLM.toolCall("call-question", QuestionTool.name, {
              questions: [{ header: "Pick", question: "Which?", options: [{ label: "A", description: "a" }] }],
            }),
          1,
          { wait: false },
        )
        expect(result.one.replies).toMatchObject([{ cause: "closed", reply: "reject" }])
        expect(result.parts).toMatchObject([{ id: "call-question", state: { status: "running" } }])
        // Server 2 asks the question's permission again, under the same call.
        expect(yield* pending(result.two.services, 1)).toMatchObject([
          { action: "question", source: { id: "call-question" } },
        ])
      }),
    30_000,
  )
})

/** Runs a turn whose first model request makes CALLS, and rejects the first of the COUNT requests, as the user does. */
const decline = (calls: () => TestLLM.Response, count: number, flags?: string) =>
  Effect.gen(function* () {
    const { llm, location, boot } = yield* makeWorld(flags)
    let first = true
    yield* llm.serve((request) => {
      if (first && request.tools.some((tool) => tool.name === "probe")) {
        first = false
        return calls()
      }
      return TestLLM.text("Done", "done")
    })
    const one = yield* boot()
    yield* Effect.addFinalizer(() => Scope.close(one.scope, Exit.void))
    const session = yield* one.sessions.create({
      location,
      agent: Agent.ID.make("build"),
      model: Model.Ref.make({ id: Model.ID.make("restart"), providerID: Provider.ID.make("test") }),
    })
    yield* one.sessions.prompt({ sessionID: session.id, text: "run it" })
    const asked = yield* pending(one.services, count)
    const request = asked[0]
    yield* Permission.Service.use((permission) => permission.reply({ requestID: request!.id, reply: "reject" })).pipe(
      Effect.provide(one.services),
    )
    yield* one.sessions.wait(session.id)
    return { asked, replies: one.replies, parts: yield* toolParts(one.sessions, session.id), llm }
  })

describe("a plain rejection of one of a message's parallel requests", () => {
  it.live(
    "tells clients that every other one is over, though the turn stops",
    () =>
      Effect.gen(function* () {
        const ids = ["call-a", "call-b", "call-c", "call-d"]
        const result = yield* decline(
          () => TestLLM.toolCalls(...ids.map((id) => StreamEvent.toolCall({ id, name: "probe", input: {} }))),
          ids.length,
        )
        expect(result.replies).toMatchObject([
          { cause: "user", reply: "reject" },
          ...ids.slice(1).map(() => ({ cause: "batch", reply: "reject" })),
        ])
        expect(result.replies.map((reply) => reply.requestID).toSorted()).toEqual(
          result.asked.map((request) => request.id).toSorted(),
        )
      }),
    30_000,
  )
})

describe("a plain rejection of a request a Code Mode host function asked", () => {
  for (const [name, code, flags] of [
    ["fetch", 'try { await fetch("https://example.invalid/page") } catch (error) { return "caught" }', undefined],
    ["Bun.file", 'try { return await Bun.file("note.txt").text() } catch (error) { return "caught" }', "full_codemode"],
    [
      "agent()",
      'try { return await agent("review the probe", { agent: "explore" }) } catch (error) { return "caught" }',
      "codemode_agents",
    ],
  ] as const)
    it.live(
      `stops the turn as the user's decline, which the program's ${name} cannot catch`,
      () =>
        Effect.gen(function* () {
          const result = yield* decline(() => TestLLM.toolCall("call-execute", "execute", { code }), 1, flags)
          expect(result.replies).toMatchObject([{ cause: "user", reply: "reject" }])
          expect(result.parts).toMatchObject([
            { id: "call-execute", state: { status: "error", error: { message: "The user declined this tool call" } } },
          ])
          // The decline ended the turn: the model was not asked again.
          expect((yield* result.llm.requests()).filter((request) => text(request).includes("call-execute"))).toEqual([])
        }),
      30_000,
    )
})
