export * as ForkFormBody from "./fork-form-body.js"

import { log } from "@clack/prompts"
import type { FormField } from "@opencode/client"

// Fork: a field's Markdown `body`, the context its answer needs, which the TUI and the app show in full before the
// field. Prompts print it as plain text.

/** FIELD's body, trimmed; none for an external step, which has no body, or a blank one. */
export function text(field: FormField) {
  if (field.type === "external") return undefined
  return field.body?.trim() || undefined
}

/** Prints FIELD's body before its prompt. */
export function show(field: FormField) {
  const body = text(field)
  if (body) log.message(body)
}
