import { Markdown } from "@opencode/session-ui/markdown"
import { Show } from "solid-js"
import "./question-dock-body.css"

/**
 * Fork: the Markdown body of the question on screen, the context the user needs to answer it, in full above the
 * question. A long body scrolls on its own, so the question and its answers stay in view below it. Each body mounts
 * anew, so the next question's body starts at its top.
 */
export function QuestionDockBody(props: { body?: string }) {
  return (
    <Show when={props.body?.trim() ? props.body : undefined} keyed>
      {(body) => (
        <div data-component="question-dock-body" data-scrollable>
          <Markdown text={body} />
        </div>
      )}
    </Show>
  )
}
