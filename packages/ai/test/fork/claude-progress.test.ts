import { EventStreamCodec } from "@smithy/eventstream-codec"
import { fromUtf8, toUtf8 } from "@smithy/util-utf8"
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { Base64 } from "effect/encoding"
import { ai, Secret } from "../../src/effect.js"
import { AmazonBedrock } from "../../src/providers/amazon-bedrock.js"
import { AnthropicMessages } from "../../src/protocols/anthropic-messages.js"
import { ClaudeProgress } from "../../src/protocols/utils/claude-progress.js"
import { it } from "../lib/effect.js"
import { fixedResponse } from "../lib/http.js"
import { generateResponse } from "../lib/response.js"
import { sseEvents } from "../lib/sse.js"
import { languageModel } from "../lib/model.js"

// Signatures are built here with the observed layout rather than copied from real responses, which encrypt the
// conversation they came from.
const varint = (value: number): number[] => (value < 0x80 ? [value] : [(value & 0x7f) | 0x80, ...varint(value >>> 7)])
const integer = (number: number, value: number) => [number << 3, ...varint(value)]
const bytes = (number: number, payload: ReadonlyArray<number>) => [
  (number << 3) | 2,
  ...varint(payload.length),
  ...payload,
]
const text = (value: string) => Array.from(new TextEncoder().encode(value))
const filler = (length: number) => Array.from({ length }, (_, index) => index % 251)

const channel = (kind?: string) => [
  ...integer(1, 20),
  ...integer(3, 2),
  ...bytes(5, filler(64)),
  ...integer(7, 1),
  ...(kind === undefined ? [] : bytes(8, text(kind))),
]
// Long enough that the container's length takes a varint of two bytes, as real ones do.
const container = (kind?: string) => [...bytes(1, channel(kind)), ...bytes(2, filler(12)), ...bytes(4, filler(900))]
const encode = (payload: ReadonlyArray<number>) => Base64.encode(new Uint8Array(payload))
const cais = (kind?: string) => encode([...integer(1, 4), ...bytes(2, container(kind)), ...integer(3, 1)])
const classic = (kind?: string) => encode([...bytes(2, container(kind)), ...integer(3, 1)])

describe("ClaudeProgress.blockKind", () => {
  test("reads the kind of a CAIS signature", () => {
    expect(ClaudeProgress.blockKind(cais("narration"))).toBe("narration")
    expect(ClaudeProgress.blockKind(cais("thinking"))).toBe("thinking")
  })

  test("reads the kind of a classic signature and of a signature wrapped in a second layer of base64", () => {
    expect(ClaudeProgress.blockKind(classic("narration"))).toBe("narration")
    expect(ClaudeProgress.blockKind(Base64.encode(cais("narration")))).toBe("narration")
    expect(ClaudeProgress.blockKind(Base64.encode(classic("thinking")))).toBe("thinking")
  })

  test("reads a signature whose padding was stripped", () => {
    const padded = cais("narration")
    expect(padded.endsWith("=")).toBe(true)
    expect(ClaudeProgress.blockKind(padded.replace(/=+$/, ""))).toBe("narration")
  })

  test("names no kind for a signature without one or one it cannot read", () => {
    expect(ClaudeProgress.blockKind(cais())).toBeUndefined()
    expect(ClaudeProgress.blockKind(cais("narration").slice(0, 120))).toBeUndefined()
    for (const signature of ["", "sig_1", "not base64!", Base64.encode("narration")])
      expect(ClaudeProgress.blockKind(signature)).toBeUndefined()
  })
})

const anthropic = languageModel({
  id: "claude-opus-5-5",
  provider: "anthropic",
  api: AnthropicMessages.api.with({ baseURL: "https://api.anthropic.test/v1/" }),
  auth: { type: "key", key: Secret.make("test") },
})

const thinking = (index: number, summary: string, signature: string) => [
  { type: "content_block_start", index, content_block: { type: "thinking", thinking: "" } },
  { type: "content_block_delta", index, delta: { type: "thinking_delta", thinking: summary } },
  { type: "content_block_delta", index, delta: { type: "signature_delta", signature } },
  { type: "content_block_stop", index },
]

const reasoningEnds = (events: ReadonlyArray<{ readonly type: string }>) =>
  events.filter((event) => event.type === "reasoning-end")

describe("Claude progress updates", () => {
  it.effect("marks the reasoning-end of an Anthropic progress update, and only that one", () =>
    Effect.gen(function* () {
      const body = sseEvents(
        { type: "message_start", message: { usage: { input_tokens: 5 } } },
        ...thinking(0, "Checking the thread.", cais("thinking")),
        ...thinking(1, "Claude writes: the reply is in section 5.", cais("narration")),
        { type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "toolu_1", name: "question" } },
        { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: "{}" } },
        { type: "content_block_stop", index: 2 },
        { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 9 } },
        { type: "message_stop" },
      )
      const response = yield* generateResponse(
        ai.request({ model: anthropic, prompt: "Ask me.", cache: "none", maxTokens: 64 }),
      ).pipe(Effect.provide(fixedResponse(body)))
      const [reasoning, progress, ...rest] = reasoningEnds(response.events)
      expect(rest).toEqual([])
      expect(reasoning).not.toHaveProperty("progress")
      expect(progress).toMatchObject({ id: "reasoning-1", progress: true })
    }),
  )

  it.effect("marks a Bedrock progress update, ended by its block or when the stream halts", () =>
    Effect.gen(function* () {
      const codec = new EventStreamCodec(toUtf8, fromUtf8)
      const frame = ([type, payload]: readonly [string, object]) =>
        codec.encode({
          headers: {
            ":message-type": { type: "string", value: "event" },
            ":event-type": { type: "string", value: type },
            ":content-type": { type: "string", value: "application/json" },
          },
          body: new TextEncoder().encode(JSON.stringify(payload)),
        })
      const body = (...events: ReadonlyArray<readonly [string, object]>) => {
        const frames = events.map(frame)
        const out = new Uint8Array(frames.reduce((sum, item) => sum + item.length, 0))
        frames.reduce((offset, item) => {
          out.set(item, offset)
          return offset + item.length
        }, 0)
        return fixedResponse(out.slice().buffer, { headers: { "content-type": "application/vnd.amazon.eventstream" } })
      }
      const model = AmazonBedrock.model("anthropic.claude-opus-5-5-v1:0", {
        baseURL: "https://bedrock-runtime.test",
        apiKey: "test-bearer",
      })
      const request = ai.request({ model, prompt: "Ask me.", cache: "none", maxTokens: 64 })
      const signed = (index: number, signature: string) => [
        ["contentBlockDelta", { contentBlockIndex: index, delta: { reasoningContent: { text: "A note." } } }] as const,
        ["contentBlockDelta", { contentBlockIndex: index, delta: { reasoningContent: { signature } } }] as const,
      ]

      const ended = yield* generateResponse(request).pipe(
        Effect.provide(
          body(
            ["messageStart", { role: "assistant" }],
            ...signed(0, cais("narration")),
            ["contentBlockStop", { contentBlockIndex: 0 }],
            ["messageStop", { stopReason: "end_turn" }],
          ),
        ),
      )
      expect(reasoningEnds(ended.events)).toMatchObject([{ id: "reasoning-0", progress: true }])

      // A redacted block stays open until the stream halts, which closes it with its signature.
      const halted = yield* generateResponse(request).pipe(
        Effect.provide(
          body(
            ["messageStart", { role: "assistant" }],
            ["contentBlockDelta", { contentBlockIndex: 0, delta: { reasoningContent: { redactedContent: "AAAA" } } }],
            [
              "contentBlockDelta",
              { contentBlockIndex: 0, delta: { reasoningContent: { signature: cais("narration") } } },
            ],
            ["messageStop", { stopReason: "end_turn" }],
          ),
        ),
      )
      expect(reasoningEnds(halted.events)).toMatchObject([{ id: "reasoning-0", progress: true }])
    }),
  )
})
