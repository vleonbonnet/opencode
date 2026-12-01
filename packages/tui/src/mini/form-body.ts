import { stringWidth } from "../util/string-width"
import type { FooterView } from "./types"

/**
 * Fork: Mini's support for a question's `body` (see `footer.form-body.tsx`) outside the view: the rows the footer
 * adds for it, and the body of a question in a `question` call's input.
 */

/**
 * Rows the footer adds for the tallest body in VIEW's form at WIDTH columns, so the body shows whole when the terminal
 * has room. Each source line takes the rows it wraps to, and a margin covers word wrapping and table borders.
 */
export function formBodyRows(view: FooterView, width: number) {
  if (view.type !== "form") return 0
  // The form's paddings and its scrollbar.
  const columns = Math.max(1, width - 6)
  const rows = view.request.fields.map((field) => {
    const body = field.type === "external" ? undefined : field.body?.trim()
    if (!body) return 0
    // A gap before the question, and the margin.
    return body.split("\n").reduce((total, line) => total + Math.max(1, Math.ceil(stringWidth(line) / columns)), 3)
  })
  return Math.max(0, ...rows)
}

/** The `body` of question ITEM from a `question` call's input, as a snapshot field. */
export function questionBody(item: unknown) {
  const body = typeof item === "object" && item !== null && "body" in item ? item.body : undefined
  return typeof body === "string" && body.trim() ? { body } : {}
}
