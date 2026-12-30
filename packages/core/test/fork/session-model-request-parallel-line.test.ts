import { describe, expect } from "bun:test"
import { Message, SystemPart, ToolDefinition } from "@opencode/ai/effect"
import { anthropic } from "@opencode/ai/providers/anthropic"
import { Flag } from "@opencode/core/flag"
import { Location } from "@opencode/core/location"
import { Project } from "@opencode/core/project"
import { AbsolutePath } from "@opencode/core/schema"
import { SessionCache } from "@opencode/core/session/cache/service"
import { CacheTools } from "@opencode/core/session/cache/tools"
import { SessionModelRequest } from "@opencode/core/session/model-request"
import { SessionModelTransport } from "@opencode/core/session/model-transport"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SessionSystemPrompt } from "@opencode/core/session/system-prompt"
import { Agent } from "@opencode/schema/agent"
import { Money } from "@opencode/schema/money"
import { Session } from "@opencode/schema/session"
import { Context, DateTime, Effect, Layer } from "effect"
import { testEffect } from "../lib/effect"
import { PluginTestLayer } from "../plugin/fixture"

const it = testEffect(PluginTestLayer)

const session = Session.Info.make({
  id: Session.ID.make("ses_parallel_line"),
  projectID: Project.ID.global,
  cost: Money.USD.zero,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: DateTime.makeUnsafe(0), updated: DateTime.makeUnsafe(0) },
  location: Location.Ref.make({ directory: AbsolutePath.make("/project") }),
})
const model = SessionRunnerModel.resolved(anthropic({ apiKey: "test" }).model("claude-opus-5"), {
  capabilities: { tools: true, input: ["text"], output: ["text"] },
  cost: [],
  limit: { context: 200_000, output: 32_000 },
})
const transport = SessionModelTransport.Service.of({
  context: () => Context.empty(),
  close: () => Effect.void,
  closeAll: Effect.void,
})
const tool = (name: string) =>
  new ToolDefinition({ name, description: name, inputSchema: { type: "object", properties: {} } })

/** The system prompt and leading tools of a request offering NAMES, in a Session whose requests carried LEADING. */
const prepare = (leading: ReadonlyArray<string>, names: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const requests = yield* SessionModelRequest.Service.pipe(Effect.provide(SessionModelRequest.layer))
    const prepared = yield* requests.primary({
      session,
      agent: Agent.ID.make("build"),
      model,
      system: [SystemPart.make(SessionSystemPrompt.make(["execute", "read"]))],
      messages: [Message.make({ id: "msg_first", role: "user", content: "Continue" })],
      tools: { definitions: names.map(tool), execute: () => Effect.die("unused tool execution") },
    })
    return {
      system: prepared.request.system[0]?.text,
      event: prepared.event.system[0]?.text,
      tools: prepared.request.tools.map((item) => item.name),
    }
  }).pipe(
    Effect.provide(
      Layer.mock(SessionCache.Service, {
        sent: () => () => Effect.die("nothing is sent"),
        archived: Effect.succeed(new Map()),
        declare: () => Effect.void,
        declarations: () =>
          Effect.succeed({
            declared: {
              base: "msg_first",
              leading: leading.map(tool),
              changes: [],
              time: 0,
            } satisfies CacheTools.Declarations,
          }),
      }),
    ),
    Effect.provideService(SessionModelTransport.Service, transport),
    Effect.provide(Flag.testLayer([], { overrides: "full_codemode" })),
  )

describe("SessionModelRequest Code Mode parallel guidance with the prompt-cache ledger", () => {
  it.effect("follows the tools the Session keeps, so adding or removing execute leaves the system prompt alone", () =>
    Effect.gen(function* () {
      const both = yield* prepare(["execute", "read"], ["execute", "read"])
      expect(both.system).toContain(SessionSystemPrompt.CODEMODE_PARALLEL_LINE)
      expect(both.event).toBe(both.system)
      expect(yield* prepare(["execute", "read"], ["read"])).toEqual(both)

      const direct = yield* prepare(["read"], ["read"])
      expect(direct.system).toContain(SessionSystemPrompt.PARALLEL_TOOLS_LINE)
      expect(yield* prepare(["read"], ["execute", "read"])).toEqual(direct)
    }),
  )
})
