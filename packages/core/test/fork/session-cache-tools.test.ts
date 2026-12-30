import { describe, expect, test } from "bun:test"
import path from "node:path"
import { ai, Message, ToolCallPart, ToolDefinition, type TextRequest } from "@opencode/ai/effect"
import { ChatCompletions, Messages } from "@opencode/ai/apis"
import { compileHttpRequest } from "@opencode/ai/fork"
import { CacheLedger } from "@opencode/core/session/cache/ledger"
import { CacheModel } from "@opencode/core/session/cache/model"
import { CacheTools } from "@opencode/core/session/cache/tools"
import { Effect, Schema } from "effect"
import { languageModel } from "../../../ai/test/lib/model"

const ALL = ["add", "remove", "replace"] as const
const anthropic = Messages.with({ baseURL: "https://api.anthropic.test/v1" })
const inline = languageModel({
  id: "claude-opus-5-5",
  provider: "anthropic",
  api: anthropic,
  capabilities: { tools: { updates: ALL } },
})
const folding = languageModel({ id: "claude-opus-5-5", provider: "anthropic", api: anthropic })
const chat = languageModel({
  id: "gpt-chat",
  provider: "openai",
  api: ChatCompletions.with({ baseURL: "https://api.openai.test/v1" }),
  capabilities: { tools: { updates: ALL } },
})

const define = (name: string, description = `${name} tool`) =>
  ToolDefinition.make({ name, description, inputSchema: { type: "object", properties: { q: { type: "string" } } } })
const read = define("read")
const question = define("question")
const questionV2 = define("question", "question tool, with a Markdown body")
const grep = define("grep")

const user = (id: string, text = id) => Message.make({ id, role: "user", content: text })
const assistant = (id: string, call?: string) =>
  Message.make({
    id,
    role: "assistant",
    content: call ? [ToolCallPart.make({ id: call, name: "read", input: {} })] : [{ type: "text", text: id }],
  })
const result = (call: string) => Message.tool({ id: call, name: "read", result: "done" })

const request = (input: {
  readonly tools: ReadonlyArray<ToolDefinition>
  readonly messages: ReadonlyArray<Message>
  readonly model?: TextRequest["model"]
}) => ai.request({ model: input.model ?? inline, system: "system", tools: input.tools, messages: input.messages })

const declared = (
  leading: ReadonlyArray<ToolDefinition>,
  changes: CacheTools.Declarations["changes"] = [],
  base = "msg_u1",
): CacheTools.Declarations => ({ base, leading, changes, time: 0 })

const plan = (input: {
  readonly declared?: CacheTools.Declarations
  readonly request: TextRequest
  readonly reply?: string
}) => CacheTools.plan({ declared: input.declared, request: input.request, reply: input.reply ?? "msg_reply", time: 1 })

/** Each message's role, with a change's names: `+name`, `-name`. */
const shape = (messages: ReadonlyArray<Message>) =>
  messages.map((message) =>
    message.role === "system" && message.tools
      ? `tools ${[...message.tools.add.map((tool) => `+${tool.name}`), ...message.tools.remove.map((name) => `-${name}`)].join(" ")}`
      : `${message.role}${message.id ? ` ${message.id}` : ""}`,
  )

const wire = (value: TextRequest) =>
  Effect.runPromise(compileHttpRequest(value, { authenticate: false })).then((compiled) => ({
    body: JSON.parse(compiled.body ?? "{}"),
    normalized: CacheModel.normalize({
      url: compiled.url,
      method: "POST",
      headers: compiled.headers,
      body: compiled.body,
      time: 0,
    }),
  }))

describe("CacheTools.plan", () => {
  test("keeps the declared leading tools and sends a redefined tool in place after the tool result", () => {
    const planned = plan({
      declared: declared([read, question]),
      request: request({
        tools: [read, questionV2],
        messages: [user("msg_u1"), assistant("msg_a1", "call-1"), result("call-1")],
      }),
      reply: "msg_a2",
    })
    expect(planned.request.tools).toEqual([read, question])
    expect(shape(planned.request.messages)).toEqual(["user msg_u1", "assistant msg_a1", "tool", "tools +question"])
    expect(planned.declarations.changes).toEqual([{ before: "msg_a2", add: [questionV2], remove: [] }])
    expect(planned.declarations.leading).toEqual([read, question])
  })

  test("places a change after the latest user message, before an assistant message the request only prefills", () => {
    const planned = plan({
      declared: declared([read, question]),
      request: request({
        tools: [read, questionV2],
        messages: [user("msg_u1"), assistant("msg_a1"), user("msg_u2"), Message.assistant("Prefilled")],
      }),
    })
    expect(shape(planned.request.messages)).toEqual([
      "user msg_u1",
      "assistant msg_a1",
      "user msg_u2",
      "tools +question",
      "assistant",
    ])
  })

  test("replays each change before the reply it was first sent with, and adds none when nothing changed", () => {
    const declarations = declared([read, question], [{ before: "msg_a2", add: [questionV2], remove: [] }])
    const planned = plan({
      declared: declarations,
      request: request({
        tools: [read, questionV2],
        messages: [
          user("msg_u1"),
          assistant("msg_a1", "call-1"),
          result("call-1"),
          assistant("msg_a2", "call-2"),
          result("call-2"),
        ],
      }),
      reply: "msg_a3",
    })
    expect(planned.request.tools).toEqual([read, question])
    expect(shape(planned.request.messages)).toEqual([
      "user msg_u1",
      "assistant msg_a1",
      "tool",
      "tools +question",
      "assistant msg_a2",
      "tool",
    ])
    expect(planned.declarations.changes).toEqual(declarations.changes)
  })

  test("keeps the tools a side thread's history adds, beside the changes its parent declared", () => {
    const handoff = Message.make(Message.tools({ add: [define("handoff")] }))
    const thread = (tools: ReadonlyArray<ToolDefinition>) =>
      plan({
        declared: declared([read, question], [{ before: "msg_a2", add: [questionV2], remove: [] }]),
        request: request({
          tools,
          messages: [user("msg_u1"), assistant("msg_a1"), user("msg_u2"), assistant("msg_a2"), handoff, user("msg_s1")],
        }),
      })
    const unchanged = thread([read, questionV2])
    expect(unchanged.request.tools).toEqual([read, question])
    expect(shape(unchanged.request.messages)).toEqual([
      "user msg_u1",
      "assistant msg_a1",
      "user msg_u2",
      "tools +question",
      "assistant msg_a2",
      "tools +handoff",
      "user msg_s1",
    ])
    const grown = thread([read, questionV2, grep])
    expect(shape(grown.request.messages).slice(-3)).toEqual(["tools +handoff", "user msg_s1", "tools +grep"])
    expect(grown.declarations.changes.at(-1)).toEqual({ before: "msg_reply", add: [grep], remove: [] })
  })

  test("removes a tool that is gone and adds a new one", () => {
    const planned = plan({
      declared: declared([read, question]),
      request: request({ tools: [question, grep], messages: [user("msg_u1")] }),
    })
    expect(shape(planned.request.messages)).toEqual(["user msg_u1", "tools +grep -read"])
    expect(planned.declarations.changes).toEqual([{ before: "msg_reply", add: [grep], remove: ["read"] }])
  })

  test("waits for a user message or tool result before it sends a change", () => {
    const declarations = declared([read, question])
    const planned = plan({
      declared: declarations,
      request: request({ tools: [read, questionV2], messages: [user("msg_u1"), assistant("msg_a1")] }),
    })
    expect(planned.request.tools).toEqual([read, question])
    expect(shape(planned.request.messages)).toEqual(["user msg_u1", "assistant msg_a1"])
    expect(planned.declarations.changes).toEqual([])
  })

  test("plans again a change whose reply never came", () => {
    const planned = plan({
      declared: declared([read, question], [{ before: "msg_lost", add: [questionV2], remove: [] }]),
      request: request({ tools: [read, questionV2], messages: [user("msg_u1"), user("msg_u2")] }),
      reply: "msg_a2",
    })
    expect(shape(planned.request.messages)).toEqual(["user msg_u1", "user msg_u2", "tools +question"])
    expect(planned.declarations.changes).toEqual([{ before: "msg_a2", add: [questionV2], remove: [] }])
  })

  test("starts again from the current tools on a rewritten history", () => {
    const current = request({ tools: [read, questionV2], messages: [user("msg_compaction"), user("msg_u9")] })
    const compacted = plan({ declared: declared([read, question]), request: current })
    expect(compacted.request).toBe(current)
    expect(compacted.declarations).toEqual({
      base: "msg_compaction",
      leading: [read, questionV2],
      changes: [],
      time: 1,
    })

    // A change whose reply is gone while a later one stays: the history was rewritten in the middle.
    const middle = request({
      tools: [read, questionV2],
      messages: [user("msg_u1"), assistant("msg_a2"), user("msg_u3")],
    })
    const rewritten = plan({
      declared: declared(
        [read, question],
        [
          { before: "msg_gone", add: [grep], remove: [] },
          { before: "msg_a2", add: [questionV2], remove: [] },
        ],
      ),
      request: middle,
    })
    expect(rewritten.request).toBe(middle)
  })

  test("sends the current tools, as before, on a route without in-place changes", () => {
    for (const model of [folding, chat]) {
      const current = request({ model, tools: [read, questionV2], messages: [user("msg_u1")] })
      const planned = plan({ declared: declared([read, question]), request: current })
      expect(planned.request).toBe(current)
      expect(planned.declarations.leading).toEqual([read, questionV2])
    }
  })

  test("starts from the current tools without declarations, and leaves a forced-answer request alone", () => {
    const current = request({ tools: [read, questionV2], messages: [user("msg_u1")] })
    expect(plan({ request: current }).request).toBe(current)
    const answer = request({ tools: [define("respond")], messages: [user("msg_u1")] })
    expect(plan({ declared: declared([read, question]), request: answer }).request).toBe(answer)
  })

  test("starts again once the history carries too many changes", () => {
    const changes = Array.from({ length: CacheTools.CHANGES }, (_, index) => ({
      before: `msg_a${index}`,
      add: [define("question", `v${index}`)],
      remove: [],
    }))
    const messages = [
      user("msg_u1"),
      ...changes.flatMap((change) => [assistant(change.before), user(`${change.before}_u`)]),
    ]
    const current = request({ tools: [read, questionV2], messages })
    const planned = plan({ declared: declared([read, question], changes), request: current })
    expect(planned.request).toBe(current)
  })

  test("sends the changes byte for byte in every later request, so the prefix the provider cached holds", async () => {
    const first = plan({
      declared: declared([read, question]),
      request: request({ tools: [read, questionV2], messages: [user("msg_u1")] }),
      reply: "msg_a1",
    })
    const second = plan({
      declared: first.declarations,
      request: request({
        tools: [read, questionV2],
        messages: [user("msg_u1"), assistant("msg_a1", "call-1"), result("call-1")],
      }),
      reply: "msg_a2",
    })
    const [one, two] = await Promise.all([wire(first.request), wire(second.request)])
    expect(one.body.tools.map((tool: { name: string }) => tool.name)).toEqual(["read", "question"])
    expect(two.body.tools).toEqual(one.body.tools)
    const prefixes = (normalized: CacheModel.Normalized) => normalized.blocks.map((block) => block.prefix)
    expect(prefixes(two.normalized).slice(0, one.normalized.blocks.length)).toEqual(prefixes(one.normalized))
    expect(two.body.messages[1]).toEqual({
      role: "system",
      content: [
        {
          type: "tool_addition",
          tool: {
            type: "tool_definition",
            definition: { name: "question", description: questionV2.description, input_schema: questionV2.inputSchema },
          },
        },
      ],
    })
    // Thinking stays bound to the same tool set: the leading tools did not change.
    const { tools } = CacheModel.analyze({
      url: "https://api.anthropic.test/v1/messages",
      method: "POST",
      headers: {},
      body: JSON.stringify(two.body),
      time: 0,
    }).thinking.produced!
    expect(tools).toBe(CacheModel.toolsBinding(one.body.tools))
  })
})

// What the seed script writes for the Sessions recorded before the upgrade.
const seeded = Schema.decodeUnknownSync(
  Schema.Array(Schema.Struct({ hash: Schema.String, definition: Schema.toCodecJson(ToolDefinition) })),
)(await Bun.file(path.join(import.meta.dir, "../../script/fork/tool-archive-seed.json")).json())

describe("CacheTools.rescue", () => {
  const keyOf = (definition: ToolDefinition) => Effect.runPromise(CacheTools.keyOf(inline, definition))

  test("the seeded question definition lowers and hashes to the hash the ledger recorded before the upgrade", async () => {
    expect(seeded).toHaveLength(1)
    expect(await keyOf(seeded[0]!.definition)).toBe("a56d2f6ffed04ae694fbeae2d27a4062")
    expect(seeded[0]!.hash).toBe("a56d2f6ffed04ae694fbeae2d27a4062")
  })

  test("rebuilds the leading tools of a Session's last request from the ledger's hashes and the archive", async () => {
    const old = seeded[0]!.definition
    const current = request({ tools: [read, questionV2], messages: [user("msg_u1")] })
    const last = [
      { name: "read", key: (await keyOf(read))! },
      { name: "question", key: (await keyOf(old))! },
    ]
    const archive = new Map([[last[1]!.key, old]])
    const rescued = await Effect.runPromise(CacheTools.rescue({ last }, current, archive))
    expect(rescued?.leading).toEqual([read, old])
    expect(rescued?.base).toBe("msg_u1")
    // Without the archived definition the hash finds nothing.
    expect(await Effect.runPromise(CacheTools.rescue({ last }, current, new Map()))).toBeUndefined()
    // The rescued declarations send the old question first, then the current one in place.
    const planned = plan({ declared: rescued, request: current })
    expect(planned.request.tools).toEqual([read, old])
    expect(shape(planned.request.messages)).toEqual(["user msg_u1", "tools +question"])
  })

  test("rebuilds the tool set a Session's thinking is bound to when the ledger kept no request", async () => {
    const old = seeded[0]!.definition
    const current = request({ tools: [read, questionV2], messages: [user("msg_u1")] })
    const oldList = await wire(request({ tools: [read, old], messages: [user("msg_u1")] }))
    const binding = CacheModel.toolsBinding(oldList.body.tools)
    const archive = new Map([[(await keyOf(old))!, old]])
    const rescued = await Effect.runPromise(CacheTools.rescue({ thinking: ["other", binding] }, current, archive))
    expect(rescued?.leading).toEqual([read, old])
    expect(await Effect.runPromise(CacheTools.rescue({ thinking: ["other"] }, current, archive))).toBeUndefined()
  })
})

describe("tool declarations in the ledger record", () => {
  const record = (): CacheLedger.SessionRecord => ({
    ...CacheLedger.emptyRecord(),
    tools: { base: "msg_u1", leading: [read], changes: [], time: 0 } as CacheLedger.SessionRecord["tools"],
  })

  test("round-trip through the record's JSON codec unchanged", () => {
    const codec = Schema.toCodecJson(CacheLedger.SessionRecord)
    const value = {
      ...CacheLedger.emptyRecord(),
      tools: declared([read, question], [{ before: "msg_a2", add: [questionV2], remove: ["grep"] }]),
    }
    const decoded = Schema.decodeUnknownSync(codec)(JSON.parse(JSON.stringify(Schema.encodeSync(codec)(value))))
    expect(decoded.tools).toEqual(value.tools)
    expect(decoded.tools?.leading[1]).toBeInstanceOf(ToolDefinition)
  })

  test("last as long as the thinking they keep valid", () => {
    const kept = record()
    expect(CacheLedger.prune(kept, CacheLedger.RETAIN_THINKING - 1)).toBe(false)
    expect(kept.tools).toBeDefined()
    const recent = { ...record(), seen: CacheLedger.RETAIN_THINKING }
    expect(CacheLedger.prune(recent, CacheLedger.RETAIN_THINKING + 1)).toBe(false)
    const idle = record()
    expect(CacheLedger.prune(idle, CacheLedger.RETAIN_THINKING)).toBe(true)
    expect(idle.tools).toBeUndefined()
  })
})
