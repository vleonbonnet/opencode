import { expect } from "bun:test"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { aiClient } from "@opencode/core/effect/app-node-platform"
import { Form } from "@opencode/core/form"
import { Session } from "@opencode/core/session"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { Location } from "@opencode/schema/location"
import { AbsolutePath } from "@opencode/schema/schema"
import { Global } from "@opencode/util/global"
import { Context, Effect, Fiber, Layer, Option, Stream } from "effect"
import { AI } from "../../../ai/src/effect"
import { OpenAIChat } from "../../../ai/src/protocols/openai-chat"
import { TestAI, TestLLM } from "../../../ai/test/lib/testing"
import { tempGlobalLayer } from "../../../core/test/fixture/global"
import { tmpdirScoped } from "../../../core/test/fixture/tmpdir"
import { it } from "../../../core/test/lib/effect"
import { ServerFetch } from "../../src/fetch"
import { languageModel } from "../../../ai/test/lib/model"

const questions = [{ question: "Which file?", header: "File", options: [{ label: "a.ts", description: "The first" }] }]

it.live(
  "marks a session that only waits on a question among the active ones, until the user answers it",
  () =>
    Effect.gen(function* () {
      const directory = (yield* tmpdirScoped("opencode-question-wait-")).path
      const llm = yield* TestLLM.Test.pipe(Effect.provide(TestLLM.layer()))
      const model = SessionRunnerModel.resolved(
        languageModel({
          id: "question-model",
          provider: "test",
          api: OpenAIChat.api.with({ baseURL: "https://api.openai.com/v1", metadataKey: "openai" }),
        }),
        {
          capabilities: { tools: true, input: ["text"], output: ["text"] },
          cost: [],
          limit: { context: 200_000, output: 8_192 },
        },
      )
      const server = yield* ServerFetch.makeWithContext(
        {
          app: { version: "test" },
          database: { path: ":memory:" },
          config: { project: false, claude: false },
          models: { fetch: false, snapshot: false },
          fs: { filewatcher: false, fff: false },
        },
        {
          overrides: [
            Global.node.replace(tempGlobalLayer),
            aiClient.replace(Layer.succeed(AI.Service, TestAI.make(llm))),
            SessionRunnerModel.node.replace(
              Layer.succeed(SessionRunnerModel.Service, {
                select: (session) =>
                  Effect.fail(new SessionRunnerModel.ModelNotSelectedError({ sessionID: session.id })),
                resolve: () => Effect.succeed(model),
              }),
            ),
          ],
        },
      )
      const request = (path: string, body?: unknown) =>
        Effect.promise(async () => {
          const response = await server.handler(
            new Request(`http://opencode.local${path}`, {
              method: body === undefined ? "GET" : "POST",
              headers: { "content-type": "application/json" },
              body: body === undefined ? undefined : JSON.stringify(body),
            }),
          )
          return { status: response.status, body: response.status === 204 ? undefined : await response.json() }
        })
      const sessions = Context.get(server.context, Session.Service)
      const bus = Context.get(server.context, Bus.Service)
      const session = yield* sessions.create({
        title: "Question",
        agent: Agent.ID.make("build"),
        model: model.ref,
        location: Location.Ref.make({ directory: AbsolutePath.make(directory) }),
      })
      const next = <A>(stream: Stream.Stream<A>) =>
        stream.pipe(Stream.runHead, Effect.map(Option.getOrThrow), Effect.forkScoped({ startImmediately: true }))
      const asked = yield* next(
        bus.subscribe(Form.Event.Created).pipe(Stream.filter((event) => event.data.form.sessionID === session.id)),
      )
      const streamed = yield* next(
        bus.subscribe(SessionEvent.Step.Streamed).pipe(Stream.filter((event) => event.data.sessionID === session.id)),
      )

      yield* llm.push(TestLLM.toolCall("call-question", "question", { questions }))
      yield* sessions.prompt({ sessionID: session.id, text: "Ask me" })
      const form = (yield* Fiber.join(asked)).data.form
      yield* Fiber.join(streamed)
      expect(yield* request("/api/session/active")).toEqual({
        status: 200,
        body: { data: { [session.id]: { type: "running", experimental: { waiting: "question" } } } },
      })

      // The answer sends the next request: the session runs a turn again.
      const gate = yield* llm.gate()
      yield* llm.push(TestLLM.text("Using a.ts", "text-after"))
      expect(yield* request(`/api/session/${session.id}/form/${form.id}/reply`, { answer: { q0: "a.ts" } })).toEqual({
        status: 204,
        body: undefined,
      })
      yield* gate.started
      expect(yield* request("/api/session/active")).toEqual({
        status: 200,
        body: { data: { [session.id]: { type: "running" } } },
      })
      yield* gate.release
      yield* sessions.wait(session.id)
      expect(yield* request("/api/session/active")).toEqual({ status: 200, body: { data: {} } })
    }).pipe(Effect.scoped),
  // The test boots a whole server.
  30_000,
)
