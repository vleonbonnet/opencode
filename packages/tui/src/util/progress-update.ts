/**
 * Fork: Claude 5 models write a progress update, a note for the user, before a tool call. The API returns it as a
 * thinking block, and the session marks the reasoning part with `progress` when the block ends. Its `text` is only
 * the provider's summary of the note, so every view labels it as such. The model reads its full note on later
 * requests and believes the user did too, so the TUI shows the summary as a note for the user: open, and visible
 * when thinking is hidden. A summary without text, as `display: "omitted"` returns, shows nothing.
 */

export const PROGRESS_UPDATE_LABEL = "Progress update (summary)"

/** Whether PART is the summary of a progress update. Every content part and grouping input fits the parameter. */
export function isProgressUpdate<Part extends { readonly type: string; readonly progress?: boolean }>(
  part: Part,
): part is Extract<Part, { readonly type: "reasoning" }> & { readonly progress: true } {
  return part.type === "reasoning" && part.progress === true
}

/** The summary to show, without OpenRouter's redaction placeholder; empty when there is nothing to show. */
export function progressUpdateText(text: string) {
  return text.replace(/\[REDACTED\]/g, "").trim()
}

/** The summary as Markdown after its italic label, as transcripts write a thought; empty without a summary. */
export function progressUpdateMarkdown(text: string, separator: string) {
  const body = progressUpdateText(text)
  return body ? `_${PROGRESS_UPDATE_LABEL}:_${separator}${body}` : ""
}
