import { describe, expect } from "bun:test"
import { Message, SystemPart, type LanguageModel } from "@opencode/ai/effect"
import { ChatCompletions, Messages } from "@opencode/ai/apis"
import {
  amazonBedrock,
  anthropicCompatible,
  cloudflareAIGateway,
  googleVertex,
  minimax,
  vercelAIGateway,
} from "@opencode/ai/providers"
import { compileRequest } from "@opencode/ai/testing"
import { Agent } from "@opencode/schema/agent"
import { Money } from "@opencode/schema/money"
import { Session } from "@opencode/schema/session"
import { Location } from "@opencode/core/location"
import { Project } from "@opencode/core/project"
import { AbsolutePath } from "@opencode/core/schema"
import { SessionModelRequest } from "@opencode/core/session/model-request"
import { SessionModelTransport } from "@opencode/core/session/model-transport"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { Context, DateTime, Effect } from "effect"
import { testEffect } from "../lib/effect"
import { PluginTestLayer } from "../plugin/fixture"
import { languageModel } from "../../../ai/test/lib/model"

const it = testEffect(PluginTestLayer)

const session = Session.Info.make({
  id: Session.ID.make("ses_cache_ttl"),
  projectID: Project.ID.global,
  cost: Money.USD.zero,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: DateTime.makeUnsafe(0), updated: DateTime.makeUnsafe(0) },
  location: Location.Ref.make({ directory: AbsolutePath.make("/project") }),
})
const transport = SessionModelTransport.Service.of({
  context: () => Context.empty(),
  close: () => Effect.void,
  closeAll: Effect.void,
})

const anthropicModel = (id: string, provider = "anthropic") =>
  languageModel({ id, provider, api: Messages.with({ baseURL: "https://api.anthropic.com/v1" }) })
const bedrock = amazonBedrock({ apiKey: "fixture", region: "us-east-1" })
const gateway = vercelAIGateway({ apiKey: "fixture" })

const oneHour = {
  Anthropic: anthropicModel("claude-opus-5-5"),
  "GitHub Copilot Claude": anthropicModel("claude-opus-5.5", "github-copilot"),
  "an Anthropic-compatible gateway": anthropicCompatible({
    apiKey: "fixture",
    baseURL: "https://gateway.example/v1",
    provider: "gateway",
  }).model("claude-sonnet-5-1"),
  "Vertex Claude": googleVertex({ accessToken: "fixture", project: "project", location: "us-east5" }).model(
    "claude-opus-4-5@20251101",
    { api: "messages" },
  ),
  "Bedrock Mantle Claude": bedrock.model("anthropic.claude-opus-5-5", { api: "messages" }),
  "Cloudflare AI Gateway Claude": cloudflareAIGateway({ accountId: "fixture", gatewayApiKey: "fixture" }).model(
    "anthropic/claude-opus-5-5",
    {
      api: "messages",
    },
  ),
  "Vercel AI Gateway Claude": gateway.model("anthropic/claude-opus-5.5", { api: "messages" }),
} satisfies Record<string, LanguageModel>

const defaultTTL = {
  "a non-Claude model on Anthropic Messages": minimax({ apiKey: "fixture" }).model("MiniMax-M3"),
  "a non-Claude model through Vercel's Anthropic Messages API": gateway.model("openai/gpt-5.5", { api: "messages" }),
  "Claude on Bedrock Converse": bedrock.model("anthropic.claude-opus-5-5"),
  // Bedrock caches these releases for five minutes only.
  "a five-minute Claude release on Bedrock Mantle": bedrock.model("us.anthropic.claude-sonnet-4-20250514-v1:0", {
    api: "messages",
  }),
  "a Claude release Bedrock does not cache, on Bedrock Mantle": bedrock.model(
    "anthropic.claude-3-haiku-20240307-v1:0",
    { api: "messages" },
  ),
  "an OpenAI Chat model": languageModel({
    id: "gpt-5.5",
    provider: "openai",
    api: ChatCompletions.with({ baseURL: "https://api.openai.com/v1" }),
  }),
} satisfies Record<string, LanguageModel>

const prepare = (
  model: LanguageModel,
  kind: "primary" | "compaction" | "generate" | "title" = "primary",
  info: Session.Info = session,
) =>
  Effect.gen(function* () {
    const requests = yield* SessionModelRequest.Service.pipe(Effect.provide(SessionModelRequest.layer))
    return yield* requests[kind]({
      session: info,
      agent: Agent.ID.make("build"),
      model: SessionRunnerModel.resolved(model, {
        capabilities: { tools: true, input: ["text"], output: ["text"] },
        cost: [],
        limit: { context: 200_000, output: 32_000 },
      }),
      system: [SystemPart.make("Base agent instructions"), SystemPart.make("Project instructions")],
      messages: [Message.user("Read the file"), Message.assistant("Reading it now"), Message.user("Continue")],
      tools: {
        definitions: [
          {
            type: "tool",
            name: "read",
            description: "Read a file",
            inputSchema: { type: "object", properties: { path: { type: "string" } } },
          },
        ],
        execute: () => Effect.die("unused tool execution"),
      },
    })
  }).pipe(Effect.provideService(SessionModelTransport.Service, transport))

const cacheControls = (value: unknown): unknown[] => {
  if (Array.isArray(value)) return value.flatMap(cacheControls)
  if (typeof value !== "object" || value === null) return []
  return Object.entries(value).flatMap(([key, item]) =>
    key !== "cache_control" ? cacheControls(item) : item === undefined ? [] : [item],
  )
}

describe("SessionModelRequest prompt cache TTL", () => {
  for (const [name, model] of Object.entries(oneHour))
    it.effect(`requests a one-hour cache from ${name}`, () =>
      Effect.gen(function* () {
        const prepared = yield* prepare(model)
        expect(prepared.request.cache).toMatchObject({ ttl: "1h" })
        const compiled = yield* compileRequest(prepared.request)
        const markers = cacheControls(compiled.body)
        // Tools, both system parts and the conversation tail, as the default placement chooses.
        expect(markers).toEqual(Array.from({ length: 4 }, () => ({ type: "ephemeral", ttl: "1h" })))
        const auto = yield* compileRequest({ ...prepared.request, cache: undefined })
        expect(JSON.stringify(compiled.body).replaceAll(',"ttl":"1h"', "")).toBe(JSON.stringify(auto.body))
      }),
    )

  for (const [name, model] of Object.entries(defaultTTL))
    it.effect(`keeps the default cache for ${name}`, () =>
      Effect.gen(function* () {
        const prepared = yield* prepare(model)
        expect(prepared.request.cache).toBeUndefined()
        const compiled = yield* compileRequest(prepared.request)
        expect(JSON.stringify(compiled.body)).not.toContain('"ttl":"1h"')
      }),
    )

  // These run once or back to back, so a one-hour write would cost twice the base input for nothing.
  for (const kind of ["compaction", "generate", "title"] as const)
    it.effect(`keeps the default cache for ${kind} requests`, () =>
      Effect.gen(function* () {
        const prepared = yield* prepare(oneHour.Anthropic, kind)
        expect(prepared.request.cache).toBeUndefined()
        expect(JSON.stringify((yield* compileRequest(prepared.request)).body)).not.toContain('"ttl":"1h"')
      }),
    )

  it.effect("keeps the default cache for a child session", () =>
    Effect.gen(function* () {
      const child = Session.Info.make({ ...session, id: Session.ID.make("ses_cache_ttl_child"), parentID: session.id })
      const prepared = yield* prepare(oneHour.Anthropic, "primary", child)
      expect(prepared.request.cache).toBeUndefined()
      expect(JSON.stringify((yield* compileRequest(prepared.request)).body)).not.toContain('"ttl":"1h"')
    }),
  )
})
