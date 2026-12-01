import type {
  SessionMessageAssistant,
  SessionMessageAssistantReasoning,
  SessionMessageAssistantText,
} from "@opencode/client/promise"
import type { Place } from "./place"

/**
 * Fork: a progress update is a note the model wrote for the user before a tool call. Its block ends marked `progress`,
 * and its text is the provider's summary of the note. The note is addressed to the user, so both timelines show it as
 * the agent's words: on a row of its own whatever the Thinking setting, never folded into a group of thoughts or calls.
 * Until its block ends it is an ordinary thought, since only the end says what it was.
 */

type Content = SessionMessageAssistant["content"][number]

export type ProgressUpdatePart = SessionMessageAssistantReasoning & { progress: true }

export function progressUpdate(content: Content | undefined): content is ProgressUpdatePart {
  return content?.type === "reasoning" && content.progress === true
}

/** Whether a part reads as the agent's words to the user: its text, or a progress update. */
export function prose(content: Content | undefined): content is SessionMessageAssistantText | ProgressUpdatePart {
  return content?.type === "text" || progressUpdate(content)
}

/** Where a progress update shows: on its own row, as the agent's text does. */
export const progressPlace: Place = { placement: "separate", group: "part" }
