export * as CacheTools from "./tools.js"

// Tool declarations: the tools a Session's requests carry, kept so that a changed tool reaches the model as a change in
// place, after the latest user message or tool result, instead of as a new leading tool list.
//
// Claude caches `tools` first and signs each thinking block against the tool set, so a new definition of any direct
// tool (an upgrade, a plugin) used to cost every Session its whole prompt cache and every earlier thinking block. A
// Session now keeps the leading list it first sent, and each later change at the place it was first sent: before the
// assistant message that answered the request carrying it. Every later request sends the leading list and replays the
// changes byte for byte where they were, and a difference from the current tools becomes one more change. Routes whose
// model lacks `capabilities.tools.updates` (the `toolUpdates` compatibility key) send the current tools as before.
//
// The declarations a Session's primary request carries are written to its ledger record before the request is sent,
// so the next request, a restart or a fork finds them. A change whose answer never came (the request failed, or a
// revert removed it) is dropped and planned again. A rewritten history (compaction, or a history that starts from
// another message) starts again from the current tools, as does a request on a route without in-place changes.
//
// Sessions recorded before declarations existed are rebuilt from what the ledger kept: the hashes of the leading
// tools of their last request, or the tool set their thinking is bound to. The definitions behind those hashes are the
// current tools and the archive of the definitions sent before (`tool-definition:<hash>` in KV).

import { ai, Message, ToolDefinition, type Model as AIModel, type TextRequest } from "@opencode/ai/effect"
import { compileHttpRequest, foldTools, planToolUpdates, toolUpdateKinds, toolsUpdate } from "@opencode/ai/fork"
import type { SessionRequestKind } from "@opencode/plugin/effect/session"
import { Clock, Effect, Option, Schema } from "effect"
import type { SessionSchema } from "../schema.js"
import { CacheModel } from "./model.js"
import type { SessionCache } from "./service.js"

/** Tools that changed at one place in the conversation: before the assistant message `before`. */
export const Change = Schema.Struct({
  /** The assistant message that answered the request which first carried the change. */
  before: Schema.String,
  add: Schema.Array(ToolDefinition),
  remove: Schema.Array(Schema.String),
})
export type Change = typeof Change.Type

/** The tools a Session's requests carry: the leading list, then each change at its place. */
export const Declarations = Schema.Struct({
  /** The first message of the history the declarations belong to; another one means the history was rewritten. */
  base: Schema.optional(Schema.String),
  leading: Schema.Array(ToolDefinition),
  changes: Schema.Array(Change),
  /** When the declarations were last written. */
  time: Schema.Number,
})
export type Declarations = typeof Declarations.Type

/** A tool definition a Session sent in its leading list, kept under the ledger's hash of its wire form. */
export const Archived = Schema.Struct({ definition: ToolDefinition, time: Schema.Number })
export type Archived = typeof Archived.Type

export const ARCHIVE_PREFIX = "tool-definition:"

// Changes a Session's history carries before its next one starts the declarations again from the current tools.
export const CHANGES = 32

/** The tool a ledger block of a request's `tools` holds, from its path (`tools[3] (question)`). */
export const blockName = (path: string) => /^tools\[\d+\] \((.+)\)$/.exec(path)?.[1]

/** What a Session's ledger record knows of the tools its requests carried. */
export interface Stored {
  readonly declared?: Declarations
  /** Without declarations: the leading tools of the last confirmed request, by name and the ledger's hash. */
  readonly last?: ReadonlyArray<{ readonly name: string; readonly key: string }>
  /** Without declarations: the tool sets (`CacheModel.toolsBinding`) its thinking is bound to, most recent first. */
  readonly thinking?: ReadonlyArray<string>
}

export interface Planned {
  /** The request to send: the declared leading tools, with every change in place. */
  readonly request: TextRequest
  /** What it carries. */
  readonly declarations: Declarations
}

/**
 * The request REQUEST becomes when it carries DECLARED, the tools the Session's requests carried so far. REQUEST's
 * own tools are the current ones; a difference becomes a change placed before the reply (REPLY, the assistant message
 * the request will produce), after the latest user message or tool result. Without a place there yet, it waits for a
 * later request. Without declarations, on a rewritten history, or where the route cannot send the changes in place,
 * REQUEST is sent as it is and starts the declarations again.
 */
export const plan = (input: {
  readonly declared: Declarations | undefined
  readonly request: TextRequest
  readonly reply: string | undefined
  readonly time: number
}): Planned => {
  const request = input.request
  const snapshot = request.tools.filter((tool): tool is ToolDefinition => tool.type === "tool")
  const base = baseOf(request.messages)
  const fresh = { request, declarations: { base, leading: snapshot, changes: [], time: input.time } }
  const declared = input.declared
  if (!declared || declared.base !== base || snapshot.length !== request.tools.length) return fresh
  if (toolUpdateKinds(request).length === 0) return fresh
  // Tools the history itself adds, as a side thread's does, stay where they are, beside the declared ones.
  const given = request.messages.filter((message) => toolsUpdate(message) !== undefined).length

  const positions = declared.changes.map((change) =>
    request.messages.findIndex((message) => message.role === "assistant" && message.id === change.before),
  )
  const missing = positions.findIndex((position) => position === -1)
  const found = missing === -1 ? positions : positions.slice(0, missing)
  // Only a change whose answer is gone, and every later one, is planned again: anything else rewrote the history.
  if (positions.slice(found.length).some((position) => position !== -1)) return fresh
  if (found.some((position, index) => index > 0 && position <= found[index - 1]!)) return fresh
  const kept = declared.changes.slice(0, found.length)
  const current = kept.reduce<ReadonlyArray<ToolDefinition>>(
    (tools, change) => foldTools(tools, change.add, change.remove),
    declared.leading,
  )
  // A request that shares none of the Session's tools (a forced answer tool) is another tool context.
  if (!current.some((tool) => snapshot.some((item) => item.name === tool.name))) return fresh

  const add = snapshot.filter((tool) => {
    const before = current.find((item) => item.name === tool.name)
    return before === undefined || !same(before, tool)
  })
  const remove = current.filter((tool) => !snapshot.some((item) => item.name === tool.name)).map((tool) => tool.name)
  // Tools that change on every request (a hook stamping a description) would grow the history without end.
  if ((add.length > 0 || remove.length > 0) && kept.length >= CHANGES) return fresh
  const at = replyIndex(request.messages)
  const change =
    (add.length > 0 || remove.length > 0) && answersUser(request.messages, at)
      ? { before: input.reply ?? "", add, remove }
      : undefined
  const markers = [
    ...kept.map((item, index) => ({ at: found[index]!, change: item })),
    ...(change ? [{ at, change }] : []),
  ]
  const messages = [
    ...request.messages.flatMap((message, index) => [
      ...markers.filter((marker) => marker.at === index).map((marker) => toolsMessage(marker.change)),
      message,
    ]),
    ...markers.filter((marker) => marker.at === request.messages.length).map((marker) => toolsMessage(marker.change)),
  ]
  const planned = { ...request, tools: declared.leading, messages }
  // The protocol folds a change it cannot send in place into the leading tools; then the current tools go instead.
  const sent = planToolUpdates(planned)
  const placed = sent.messages.filter((message) => toolsUpdate(message) !== undefined).length
  if (sent.tools !== planned.tools || placed !== markers.length + given) return fresh
  return {
    request: planned,
    declarations: {
      base,
      leading: declared.leading,
      changes: change ? [...kept, change] : kept,
      time: input.time,
    },
  }
}

/** Whether A and B are the same definition, as far as a request can tell. */
export const same = (a: ToolDefinition, b: ToolDefinition) => identity(a) === identity(b)

const identity = (tool: ToolDefinition) =>
  JSON.stringify([tool.name, tool.description, tool.inputSchema, tool.outputSchema, tool.freeform, tool.native])

/** The first message of a request's history: its first one that came from a stored message. */
const baseOf = (messages: TextRequest["messages"]) =>
  messages.find((message) => message.role !== "system" && message.id !== undefined)?.id

/** Where the reply starts: after the history, before an assistant message the request only prefills. */
const replyIndex = (messages: TextRequest["messages"]) => {
  const last = messages.findLastIndex((message) => message.role !== "assistant" || message.id !== undefined)
  return last + 1
}

/** Whether a change can go at AT: after a user message or tool result, as a mid-conversation system message must. */
const answersUser = (messages: TextRequest["messages"], at: number) => {
  const role = messages.slice(0, at).findLast((message) => message.role !== "system")?.role
  return role === "user" || role === "tool"
}

const toolsMessage = (change: Change) => Message.make(Message.tools({ add: change.add, remove: change.remove }))

/**
 * Declarations for a Session the ledger knew before declarations existed, from what it kept: the leading tools of its
 * last request by hash, or else the tool set its thinking is bound to. Each candidate definition, current or archived,
 * is lowered as REQUEST's route sends it and hashed as the ledger does. Undefined when the hashes find no definitions.
 */
export const rescue: (
  stored: Stored,
  request: TextRequest,
  archive: ReadonlyMap<string, ToolDefinition>,
) => Effect.Effect<Declarations | undefined> = Effect.fn("CacheTools.rescue")(function* (stored, request, archive) {
  const snapshot = request.tools.filter((tool): tool is ToolDefinition => tool.type === "tool")
  const candidates = yield* Effect.forEach([...snapshot, ...archive.values()], (definition) =>
    lower(request.model, definition).pipe(Effect.map((wire) => (wire === undefined ? [] : [{ definition, wire }]))),
  ).pipe(Effect.map((items) => items.flat()))
  const keyed = candidates.map((item) => ({ ...item, key: CacheModel.toolKey(item.wire) }))
  const leading = rebuilt(stored, snapshot, keyed)
  if (leading === undefined) return undefined
  return {
    base: baseOf(request.messages),
    leading,
    changes: [],
    time: yield* Clock.currentTimeMillis,
  } satisfies Declarations
})

type Candidate = { readonly definition: ToolDefinition; readonly wire: unknown; readonly key: string }

// Enough for a few archived versions of a few tools; a Session needing more starts from the current tools.
const COMBINATIONS = 256

const rebuilt = (stored: Stored, snapshot: ReadonlyArray<ToolDefinition>, candidates: ReadonlyArray<Candidate>) => {
  const leading = stored.last?.map(
    (block) => candidates.find((item) => item.key === block.key && item.definition.name === block.name)?.definition,
  )
  if (leading?.length && leading.every((item) => item !== undefined)) return leading
  if (!stored.thinking?.length) return undefined
  // The tool set alone is known: each current tool, or an archived definition of the same name, in the current order.
  const choices = snapshot.map((tool) => {
    const named = candidates.filter((item) => item.definition.name === tool.name)
    const current = named.find((item) => item.definition === tool)
    return current ? [current, ...named.filter((item) => item !== current)] : named
  })
  if (choices.some((options) => options.length === 0)) return undefined
  const total = choices.reduce((count, options) => count * options.length, 1)
  if (total > COMBINATIONS) return undefined
  const sets = Array.from({ length: total }, (_, index) =>
    choices.map((options, position) => {
      const stride = choices.slice(position + 1).reduce((count, rest) => count * rest.length, 1)
      return options[Math.floor(index / stride) % options.length]!
    }),
  )
  for (const binding of stored.thinking) {
    const match = sets.find((set) => CacheModel.toolsBinding(set.map((item) => item.wire)) === binding)
    if (match) return match.map((item) => item.definition)
  }
  return undefined
}

/** DEFINITION as MODEL's route puts it in a request's `tools`; undefined when the route does not compile it. */
const lower = (model: AIModel, definition: ToolDefinition) =>
  compileHttpRequest(ai.request({ model, tools: [definition], messages: [Message.user(".")] }), {
    authenticate: false,
  }).pipe(
    Effect.option,
    Effect.map((compiled) => {
      const body = Option.getOrUndefined(compiled)?.body
      const parsed = body === undefined ? undefined : (JSON.parse(body) as { readonly tools?: unknown })
      return Array.isArray(parsed?.tools) && parsed.tools.length === 1 ? (parsed.tools[0] as unknown) : undefined
    }),
  )

/** The ledger's hash of DEFINITION as MODEL's route sends it: the key of its archive entry. */
export const keyOf = (model: AIModel, definition: ToolDefinition) =>
  lower(model, definition).pipe(Effect.map((wire) => (wire === undefined ? undefined : CacheModel.toolKey(wire))))

/**
 * The Session request REQUEST with the tools the Session declared: the request to send, and for a primary request
 * about to be sent (REPLY is its assistant message), what it carries is recorded first.
 */
export const apply: (
  input: {
    readonly cache: SessionCache.Interface | undefined
    readonly kind: SessionRequestKind
    readonly sessionID: SessionSchema.ID
    readonly reply?: string
    readonly dryRun?: boolean
  },
  request: TextRequest,
) => Effect.Effect<TextRequest> = Effect.fn("CacheTools.apply")(function* (input, request) {
  const cache = input.cache
  if (!cache || input.kind === "title" || request.tools.length === 0) return request
  const stored = yield* cache.declarations(input.sessionID)
  const declared =
    stored.declared ??
    ((stored.last?.length || stored.thinking?.length) && toolUpdateKinds(request).length > 0
      ? yield* rescue(stored, request, yield* cache.archived)
      : undefined)
  const planned = plan({ declared, request, reply: input.reply, time: yield* Clock.currentTimeMillis })
  if (input.kind === "primary" && !input.dryRun && input.reply !== undefined)
    yield* cache.declare({ sessionID: input.sessionID, declarations: planned.declarations })
  return planned.request
})
