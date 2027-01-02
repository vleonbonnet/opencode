import type { OpenCodeEvent } from "@opencode/client"
import type { SelectedEvent, SubscribeOptions } from "@opencode/client/promise/api"

/** The events of the bus. The event feed makes the others for its own streams, so plugins never see them. */
export type EventType = Exclude<
  OpenCodeEvent["type"],
  "server.connected" | `experimental.space.${string}` | "experimental.session.tool.progress.changed"
>

export interface EventDomain {
  readonly subscribe: <Type extends EventType = EventType>(
    options?: SubscribeOptions<Type>,
  ) => AsyncIterable<SelectedEvent<OpenCodeEvent, Type>>
}
