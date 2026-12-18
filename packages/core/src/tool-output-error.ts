export * as ToolOutputError from "./tool-output-error.js"

import { Effect } from "effect"
import type { SessionError } from "@opencode/schema/session-error"
import type { ToolOutput } from "./tool-output.js"

/**
 * ERROR with its message and any provider response body bounded as OUTPUT bounds a tool's output, the full text saved,
 * since the model reads both. ERROR itself when both fit. A failed save leaves the text bounded, never a defect.
 */
export const bound = Effect.fnUntraced(function* (output: ToolOutput.Interface, error: SessionError.Error) {
  const message = yield* cut(output, error.message)
  const body = error.response === undefined ? undefined : yield* cut(output, error.response.body)
  if (message === undefined && body === undefined) return error
  return {
    ...error,
    ...(message === undefined ? {} : { message }),
    ...(body === undefined ? {} : { response: { ...error.response, body } }),
  }
})

/** TEXT bounded as tool output, or undefined when it fits. */
const cut = Effect.fnUntraced(function* (output: ToolOutput.Interface, text: string) {
  const result = yield* output.truncate({ content: [{ type: "text", text }] })
  if (result.metadata?.truncated !== true) return undefined
  return result.content.flatMap((item) => (item.type === "text" ? [item.text] : [])).join("\n")
})
