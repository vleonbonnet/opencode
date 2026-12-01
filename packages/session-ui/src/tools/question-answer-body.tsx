import { Show } from "solid-js"
import { Markdown } from "../components/markdown"
import "./question-answer-body.css"

/**
 * Fork: the Markdown body of an answered question, the context the user read before answering, shown above the
 * question as the dock showed it.
 */
export function QuestionAnswerBody(props: { body?: string }) {
  return (
    <Show when={props.body?.trim() ? props.body : undefined}>
      {(body) => (
        <div data-slot="question-answer-body">
          <Markdown text={body()} />
        </div>
      )}
    </Show>
  )
}
