import { describe, expect } from "bun:test"
import { Message, SystemPart, type LanguageModel, type RequestOptions } from "@opencode/ai/effect"
import { ChatCompletions, Messages } from "@opencode/ai/apis"
import { mergeJsonRecords, mergeTransport } from "@opencode/ai/fork"
import { amazonBedrock, googleVertex, minimax } from "@opencode/ai/providers"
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
  id: Session.ID.make("ses_thinking_display"),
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

/** MODEL with OPTIONS over its own, `native` and `http` field by field. */
const withOptions = (model: LanguageModel, options: RequestOptions): LanguageModel => ({
  ...model,
  options: {
    ...model.options,
    ...options,
    native: { ...model.options?.native, ...options.native },
    http: { ...model.options?.http, ...options.http },
  },
})

/** The body a request sends: the protocol's lowering with the HTTP body overlaid, as the HTTP transport does. */
const sent = (model: LanguageModel, kind: "primary" | "compaction" | "generate" | "title" = "primary") =>
  Effect.gen(function* () {
    const requests = yield* SessionModelRequest.Service.pipe(Effect.provide(SessionModelRequest.layer))
    const prepared = yield* requests[kind]({
      session,
      agent: Agent.ID.make("build"),
      model: SessionRunnerModel.resolved(model, {
        capabilities: { tools: true, input: ["text"], output: ["text"] },
        cost: [],
        limit: { context: 200_000, output: 32_000 },
      }),
      system: [SystemPart.make("Base agent instructions")],
      messages: [Message.user("Think it through")],
    })
    const compiled = yield* compileRequest(prepared.request)
    const http = mergeTransport(model.options, prepared.request).http
    return mergeJsonRecords(compiled.body as Record<string, unknown>, http?.body) ?? {}
  }).pipe(Effect.provideService(SessionModelTransport.Service, transport))

const thinkingOf = (body: Record<string, unknown>) => body.thinking
const converseThinking = (body: Record<string, unknown>) =>
  (body.additionalModelRequestFields as Record<string, unknown> | undefined)?.thinking

const adaptive = (model: LanguageModel) => withOptions(model, { native: { thinking: { type: "adaptive" } } })

describe("SessionModelRequest thinking display", () => {
  const messages = {
    Anthropic: anthropicModel("claude-opus-5-5"),
    "GitHub Copilot Claude": anthropicModel("claude-opus-5.5", "github-copilot"),
    "Vertex Claude": googleVertex({ accessToken: "fixture", project: "project", location: "us-east5" }).model(
      "claude-opus-4-7",
      { api: "messages" },
    ),
    "Bedrock Mantle Claude": amazonBedrock({ apiKey: "fixture", region: "us-east-1" }).model(
      "anthropic.claude-sonnet-4-6",
      { api: "messages" },
    ),
  } satisfies Record<string, LanguageModel>

  for (const [name, model] of Object.entries(messages))
    it.effect(`asks ${name} for summarized adaptive thinking`, () =>
      Effect.gen(function* () {
        for (const kind of ["primary", "compaction", "generate", "title"] as const)
          expect(thinkingOf(yield* sent(adaptive(model), kind))).toMatchObject({
            type: "adaptive",
            display: "summarized",
          })
      }),
    )

  it.effect("asks a Claude 5 request that leaves thinking out for summarized adaptive thinking", () =>
    Effect.gen(function* () {
      // Claude 5.1 and later also bind thinking blocks; the display joins that binding.
      expect(thinkingOf(yield* sent(anthropicModel("claude-opus-5-5")))).toEqual({
        type: "adaptive",
        display: "summarized",
        block_binding: { prefix_mismatch_behavior: "drop_block" },
      })
      expect(thinkingOf(yield* sent(anthropicModel("claude-sonnet-5")))).toEqual({
        type: "adaptive",
        display: "summarized",
      })
      // Claude 4.8 does not think unless asked to, so nothing is added.
      expect(thinkingOf(yield* sent(anthropicModel("claude-opus-4-8")))).toBeUndefined()
    }),
  )

  it.effect("keeps an explicit display, other thinking modes and non-Claude models as they are", () =>
    Effect.gen(function* () {
      const claude = anthropicModel("claude-opus-4-7")
      const thinking = (value: Record<string, unknown>) => withOptions(claude, { native: { thinking: value } })

      expect(thinkingOf(yield* sent(thinking({ type: "adaptive", display: "omitted" })))).toEqual({
        type: "adaptive",
        display: "omitted",
      })
      expect(thinkingOf(yield* sent(thinking({ type: "disabled" })))).toEqual({ type: "disabled" })
      expect(thinkingOf(yield* sent(thinking({ type: "enabled", budgetTokens: 4_000 })))).toEqual({
        type: "enabled",
        budget_tokens: 4_000,
      })
      expect(thinkingOf(yield* sent(adaptive(minimax({ apiKey: "fixture" }).model("MiniMax-M3"))))).toEqual({
        type: "adaptive",
      })
      const chat = languageModel({
        id: "gpt-5.5",
        provider: "openai",
        api: ChatCompletions.with({ baseURL: "https://api.openai.com/v1" }),
      })
      expect(thinkingOf(yield* sent(chat))).toBeUndefined()
    }),
  )

  it.effect("adds the display where a body overlay chooses adaptive thinking", () =>
    Effect.gen(function* () {
      const overlaid = withOptions(anthropicModel("claude-opus-4-7"), {
        native: { thinking: { type: "enabled", budgetTokens: 4_000 } },
        http: { body: { thinking: { type: "adaptive" } } },
      })

      expect(thinkingOf(yield* sent(overlaid))).toEqual({
        type: "adaptive",
        budget_tokens: 4_000,
        display: "summarized",
      })
    }),
  )

  it.effect("asks Claude on Bedrock Converse for summarized adaptive thinking", () =>
    Effect.gen(function* () {
      const bedrock = amazonBedrock({ apiKey: "fixture", region: "us-east-1" })
      // Variants send Converse's adaptive thinking through the body.
      const body = (id: string, thinking: Record<string, unknown>) =>
        withOptions(bedrock.model(id), {
          http: { body: { additionalModelRequestFields: { thinking, output_config: { effort: "high" } } } },
        })

      expect(converseThinking(yield* sent(body("anthropic.claude-sonnet-4-6", { type: "adaptive" })))).toEqual({
        type: "adaptive",
        display: "summarized",
      })
      expect(converseThinking(yield* sent(bedrock.model("anthropic.claude-opus-5-5")))).toEqual({
        type: "adaptive",
        display: "summarized",
        block_binding: { prefix_mismatch_behavior: "drop_block" },
      })
      expect(converseThinking(yield* sent(bedrock.model("us.anthropic.claude-sonnet-5")))).toEqual({
        type: "adaptive",
        display: "summarized",
      })
      expect(
        converseThinking(yield* sent(body("anthropic.claude-opus-4-7", { type: "adaptive", display: "omitted" }))),
      ).toEqual({ type: "adaptive", display: "omitted" })
      const manual = withOptions(bedrock.model("anthropic.claude-sonnet-4-5"), {
        native: { thinking: { type: "enabled", budgetTokens: 4_000 } },
      })
      expect(converseThinking(yield* sent(manual))).toEqual({ type: "enabled", budget_tokens: 4_000 })
      expect(converseThinking(yield* sent(bedrock.model("anthropic.claude-opus-4-8")))).toBeUndefined()
      expect(converseThinking(yield* sent(bedrock.model("amazon.nova-2-lite-v1:0")))).toBeUndefined()
    }),
  )
})
