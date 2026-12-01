import type { SessionMessageAssistantReasoning } from "@opencode/client/promise"
import { useI18n } from "@opencode/ui/context/i18n"
import { Show } from "solid-js"
import { PacedMarkdown } from "./message-content"
import "./progress-update.css"

/**
 * Fork: a progress update, a note the model wrote for the user before a tool call. Only the provider's summary of it
 * reaches the app, so a label says so above it. It reads as the agent's words, open, and without text it shows nothing.
 */
export function ProgressUpdate(props: { id: string; content: SessionMessageAssistantReasoning }) {
  const i18n = useI18n()

  return (
    <Show when={props.content.text.trim()}>
      <div data-component="progress-update" data-timeline-part-id={props.id}>
        <div data-slot="progress-update-label">{i18n.t("ui.message.progressUpdate")}</div>
        <PacedMarkdown text={props.content.text} cacheKey={props.id} streaming={false} />
      </div>
    </Show>
  )
}
