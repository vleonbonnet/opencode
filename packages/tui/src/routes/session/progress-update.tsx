import { createMemo, Show } from "solid-js"
import type { SessionMessageAssistant, SessionMessageAssistantReasoning } from "@opencode/client"
import { useTheme } from "../../context/theme"
import { PROGRESS_UPDATE_LABEL, progressUpdateText } from "../../util/progress-update"
import { TextPart } from "./message-parts"

/**
 * Fork: a progress update's summary, shown as a note for the user rather than a thought. It reads as the agent's
 * words, open and in the thinking modes alike, under a label that says only a summary reached the user. The row
 * mounts once `session.reasoning.ended` marks the block; until then the block streams as an ordinary thought.
 */
export function ProgressUpdatePart(props: {
  last: boolean
  part: SessionMessageAssistantReasoning
  partID: string
  message: SessionMessageAssistant
}) {
  const theme = useTheme()
  const text = createMemo(() => progressUpdateText(props.part.text))
  return (
    <Show when={text()}>
      <box flexDirection="column" flexShrink={0}>
        <box paddingLeft={3}>
          <text fg={theme.text.muted}>{PROGRESS_UPDATE_LABEL}</text>
        </box>
        <TextPart
          part={{ type: "text", text: text() }}
          partID={props.partID}
          message={props.message}
          last={props.last}
        />
      </box>
    </Show>
  )
}
