export * as ToolProgress from "./tool-progress"

import type { OpenCodeEvent } from "@opencode/protocol/groups/event"
import type { SessionEvent } from "@opencode/schema/session-event"
import { isDeepStrictEqual } from "node:util"

/** One call's metadata as a stream last got it, by field; a list's items are kept one by one. */
type Sent = ReadonlyMap<string, unknown>

/** What a stream last got of each running call. */
export type Calls = Map<string, Sent>

type Ended = SessionEvent.Tool.Success | SessionEvent.Tool.Failed

const key = (event: SessionEvent.Tool.Progress | Ended) => `${event.data.assistantMessageID}/${event.data.id}`

// A tool may change an object it sent before, so its text is kept. A frozen one is the same as long as it is the same
// object, which spares writing out a long list to find the item that changed.
const keep = (value: unknown) => (Object.isFrozen(value) ? value : { json: JSON.stringify(value) })

const snapshot = (metadata: SessionEvent.Tool.Progress["data"]["metadata"]): Sent =>
  new Map(
    Object.entries(metadata).map(([field, value]) => [field, Array.isArray(value) ? value.map(keep) : keep(value)]),
  )

const same = (left: unknown, right: unknown) => left === right || isDeepStrictEqual(left, right)

/** What `event` changes for a stream that has `before`, or nothing when its metadata is as it was. */
function changes(
  event: SessionEvent.Tool.Progress,
  before: Sent,
  after: Sent,
): SessionEvent.Tool.ProgressChanged | undefined {
  const { metadata: current, ...call } = event.data
  const metadata: Record<string, (typeof current)[string]> = {}
  const lists: Record<string, SessionEvent.Tool.ProgressChanged["data"]["lists"][string]> = {}
  for (const [field, value] of Object.entries(current)) {
    const last = before.get(field)
    const next = after.get(field)
    if (Array.isArray(value) && Array.isArray(last) && Array.isArray(next)) {
      const items = value.flatMap((item, index) =>
        index < last.length && same(last[index], next[index]) ? [] : [{ index, value: item }],
      )
      if (items.length > 0 || last.length !== value.length) lists[field] = { length: value.length, items }
      continue
    }
    if (!same(last, next)) metadata[field] = value
  }
  if (Object.keys(metadata).length === 0 && Object.keys(lists).length === 0) return undefined
  return { ...event, type: "experimental.session.tool.progress.changed", data: { ...call, metadata, lists } }
}

/** Forgets a call that ended. */
export function end(calls: Calls, event: Ended) {
  calls.delete(key(event))
}

/**
 * Returns what to send of `event` to a stream that asked for changes, given what it last got, its `calls`. That is the
 * event itself for a call the stream has not heard of yet, or one that lost a field. Streams that have the same share
 * the answer.
 */
export function diff(event: SessionEvent.Tool.Progress) {
  const id = key(event)
  const answers = new Map<Sent, OpenCodeEvent | undefined>()
  // Taken for the first stream that asks, since most servers have none.
  let after: Sent | undefined
  return (calls: Calls) => {
    const next = (after ??= snapshot(event.data.metadata))
    const before = calls.get(id)
    calls.set(id, next)
    if (!before || Array.from(before.keys()).some((field) => !next.has(field))) return event
    if (!answers.has(before)) answers.set(before, changes(event, before, next))
    return answers.get(before)
  }
}
