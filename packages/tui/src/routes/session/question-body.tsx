import { createMemo, Show } from "solid-js"
import { useTheme } from "../../context/theme"
import { FieldBodyMarkdown } from "../../ui/form-field-body"

/**
 * Fork: the `body` of the question at INDEX in a `question` call's input, shown above the question in the answered
 * transcript row, so the context the user answered from stays next to the answer.
 */
export function QuestionRowBody(props: { questions: unknown; index: number }) {
  const theme = useTheme()
  const body = createMemo(() => {
    const item = Array.isArray(props.questions) ? props.questions[props.index] : undefined
    const value = typeof item === "object" && item !== null && "body" in item ? item.body : undefined
    return typeof value === "string" ? value.trim() : ""
  })
  return (
    <Show when={body()}>
      {(content) => (
        <box marginBottom={1}>
          <FieldBodyMarkdown content={content()} fg={theme.text.muted} />
        </box>
      )}
    </Show>
  )
}
