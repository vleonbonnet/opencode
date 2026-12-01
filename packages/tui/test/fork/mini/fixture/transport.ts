import { spyOn } from "bun:test"
import {
  OpenCode,
  type EventSubscribeOutput,
  type FormInfo,
  type MessageListOutput,
  type OpenCodeClient,
} from "@opencode/client/promise"

/** A minimal client for the Mini transport, after `sdk` in test/mini/stream-v2.transport.test.ts. */

type Event = EventSubscribeOutput

export function feed() {
  const values: Event[] = []
  let closed = false
  let wake: (() => void) | undefined
  const stream = (async function* (): AsyncGenerator<Event, void, unknown> {
    while (!closed || values.length > 0) {
      if (values.length === 0) {
        await new Promise<void>((resolve) => {
          wake = resolve
        })
        continue
      }
      const value = values.shift()
      if (value) yield value
    }
  })()
  return {
    stream,
    push(value: Event) {
      values.push(value)
      wake?.()
      wake = undefined
    },
    close() {
      closed = true
      wake?.()
      wake = undefined
    },
  }
}

export function connected() {
  return { id: "evt_connected", type: "server.connected", data: {} } satisfies Event
}

export function durable(sessionID: string, seq = 0) {
  return { aggregateID: sessionID, seq, version: 1 as const }
}

export function client(input: {
  stream: ReturnType<typeof feed>
  messages?: Record<string, MessageListOutput["data"]>
  forms?: Record<string, FormInfo[]>
}) {
  const sdk = OpenCode.make({ baseUrl: "https://opencode.test" })
  const ok = <T>(data: T) => Promise.resolve(data)
  spyOn(sdk.event, "subscribe").mockImplementation((() => input.stream.stream) as OpenCodeClient["event"]["subscribe"])
  spyOn(sdk.message, "list").mockImplementation((request) =>
    ok({ data: input.messages?.[request.sessionID] ?? [], cursor: {} }),
  )
  spyOn(sdk.permission, "list").mockImplementation(() => ok([]))
  spyOn(sdk.session.form, "list").mockImplementation((request) => ok(input.forms?.[request.sessionID] ?? []))
  spyOn(sdk.form, "list").mockImplementation(() =>
    ok({ location: { directory: "/tmp", project: { id: "proj_1", directory: "/tmp", canonical: "/tmp" } }, data: [] }),
  )
  spyOn(sdk.session, "active").mockImplementation(() => ok({}))
  spyOn(sdk.session.inbox, "list").mockImplementation(() => ok([]))
  spyOn(sdk.experimental.session, "wait").mockImplementation(() => ok(undefined))
  spyOn(sdk.session, "list").mockImplementation(
    () => ok({ location: { directory: "/tmp", project: { id: "proj_1", directory: "/tmp" } }, data: [] }) as never,
  )
  return sdk
}
