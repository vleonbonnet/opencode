import { Effect, Result } from "effect"
import { Base64 } from "effect/encoding"
import type { AIError } from "../../schema/index.js"
import { StreamEvent, type ProviderMetadata } from "../../schema/index.js"

/**
 * Fork: Claude 5 models can write a progress update before a tool call, a note for the user rather than reasoning.
 * It comes back as a `thinking` block, and every `display` returns at most a summary of it, so a reader that takes it
 * for reasoning hides what the model meant the user to read. The block's signature names its kind, "narration" for a
 * progress update; these helpers mark the `reasoning-end` events of such blocks with `progress`.
 *
 * The signature is an undocumented protobuf message: field 2 holds a container whose field 1, the channel block,
 * holds the kind in field 8. The CAIS envelope starts with a version in field 1; the classic one starts with field 2.
 * A proxy may wrap the signature in a second layer of base64, which then decodes to the ASCII of an inner signature.
 */

const PROGRESS = "narration"

const decode = (text: string) => Result.getOrUndefined(Base64.decode(text.padEnd(Math.ceil(text.length / 4) * 4, "=")))

const payload = (signature: string) => {
  const bytes = decode(signature)
  // "C" begins a base64 CAIS signature, "E" a classic one.
  if (bytes?.[0] === 0x43 || bytes?.[0] === 0x45) return decode(new TextDecoder().decode(bytes))
  return bytes
}

/** The varint at OFFSET of BYTES and the offset after it, or undefined when BYTES end inside it. */
const varint = (bytes: Uint8Array, offset: number, value = 0, shift = 0): readonly [number, number] | undefined => {
  if (offset >= bytes.length || shift > 49) return undefined
  const next = value + (bytes[offset]! & 0x7f) * 2 ** shift
  return bytes[offset]! & 0x80 ? varint(bytes, offset + 1, next, shift + 7) : [next, offset + 1]
}

/** The bytes of the first length-delimited field NUMBER of protobuf message BYTES, from OFFSET on. */
const field = (bytes: Uint8Array | undefined, number: number, offset = 0): Uint8Array | undefined => {
  if (bytes === undefined || offset >= bytes.length) return undefined
  const tag = varint(bytes, offset)
  if (tag === undefined) return undefined
  const wire = tag[0] % 8
  if (wire === 0) {
    const skipped = varint(bytes, tag[1])
    return skipped && field(bytes, number, skipped[1])
  }
  if (wire === 1) return field(bytes, number, tag[1] + 8)
  if (wire === 5) return field(bytes, number, tag[1] + 4)
  if (wire !== 2) return undefined
  const length = varint(bytes, tag[1])
  if (length === undefined || length[1] + length[0] > bytes.length) return undefined
  if (Math.floor(tag[0] / 8) === number) return bytes.subarray(length[1], length[1] + length[0])
  return field(bytes, number, length[1] + length[0])
}

/** The kind a Claude thinking block's SIGNATURE names, such as "thinking" or "narration", or undefined. */
export const blockKind = (signature: string) => {
  const kind = field(field(field(payload(signature), 2), 1), 8)
  return kind && new TextDecoder().decode(kind)
}

const signature = (metadata: ProviderMetadata | undefined) =>
  Object.values(metadata ?? {})
    .map((entry) => entry.signature)
    .find((value) => typeof value === "string")

const progress = (event: StreamEvent) => {
  if (event.type !== "reasoning-end") return event
  const value = signature(event.providerMetadata)
  if (typeof value !== "string" || blockKind(value) !== PROGRESS) return event
  return StreamEvent.reasoningEnd({ ...event, progress: true })
}

/** EVENTS, with `progress` on the `reasoning-end` of each progress update. */
export const mark = (events: ReadonlyArray<StreamEvent>) =>
  events.some((event) => event.type === "reasoning-end") ? events.map(progress) : events

/** A protocol's stream STEP that marks the progress updates it ends. */
export const step =
  <State, Event>(
    inner: (state: State, event: Event) => Effect.Effect<readonly [State, ReadonlyArray<StreamEvent>], AIError>,
  ) =>
  (state: State, event: Event) =>
    inner(state, event).pipe(Effect.map(([next, events]) => [next, mark(events)] as const))

/** A protocol's stream ONHALT that marks the progress updates it ends. */
export const onHalt =
  <State>(inner: (state: State) => Effect.Effect<ReadonlyArray<StreamEvent>, AIError>) =>
  (state: State) =>
    inner(state).pipe(Effect.map(mark))

export * as ClaudeProgress from "./claude-progress.js"
