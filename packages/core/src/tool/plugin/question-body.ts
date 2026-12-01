export * as QuestionBody from "./question-body.js"

import { ToolFailure } from "@opencode/ai/effect"
import type { Question } from "@opencode/schema/question"
import type { Tool } from "@opencode/schema/tool"
import { Effect, Option } from "effect"
import type { Session } from "../../session.js"
import type { SessionMessage } from "../../session/message.js"

/**
 * Fork: Claude 5 models often explain a question in a progress update, written just before the call, of which the user
 * sees only the provider's summary of a sentence or two. The model reads its full note afterwards and believes the
 * user did too. The question tool refuses such a call unless a question carries the context in its `body`.
 */

export const note = `- Text you write before calling this tool may reach the user only as a short summary. Put what the user needs to answer each question (what it is about, your findings, an example, the trade-offs of the options) in its \`body\`, in Markdown; it is shown in full above the question.`

export const refusal =
  "The user did not see the note you wrote before this call: they were shown only a summary of a sentence or two. Call the tool again, and put what the user needs to answer each question (what it is about, your findings, an example, the trade-offs of the options) in its `body`, in Markdown."

/** Whether CONTENT has a progress update and no text between the previous tool call and tool call ID. */
export const afterProgress = (content: ReadonlyArray<SessionMessage.AssistantContent>, id: string) => {
  const index = content.findIndex((item) => item.type === "tool" && item.id === id)
  if (index < 0) return false
  const before = content.slice(0, index)
  const segment = before.slice(before.findLastIndex((item) => item.type === "tool") + 1)
  return (
    segment.some((item) => item.type === "reasoning" && item.progress === true) &&
    !segment.some((item) => item.type === "text" && item.text.trim() !== "")
  )
}

/** Refuse the question call of CONTEXT when its context reached the user only as a progress update's summary. */
export const check = Effect.fnUntraced(function* (
  sessions: Option.Option<Session.Interface>,
  questions: ReadonlyArray<Question.Prompt>,
  context: Pick<Tool.Context, "sessionID" | "messageID" | "id">,
) {
  if (Option.isNone(sessions)) return
  if (questions.some((question) => question.body !== undefined && question.body.trim() !== "")) return
  const message = yield* sessions.value.message({ sessionID: context.sessionID, messageID: context.messageID })
  if (message?.type !== "assistant" || !afterProgress(message.content, context.id)) return
  return yield* new ToolFailure({ message: refusal })
})
