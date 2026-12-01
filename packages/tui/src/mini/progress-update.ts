import { progressUpdateMarkdown } from "../util/progress-update"
import type { FragmentRef, FragmentReconciler } from "./stream-v2.fragment"
import type { StreamCommit } from "./types"

/**
 * Fork: Mini's side of progress updates (see `util/progress-update.ts`). A progress block streams as a thought, and
 * its end marks it. Mini then writes the summary as a note for the user, as assistant text after an italic label,
 * whatever the thinking setting, and once only. Scrollback rows cannot be rewritten, so the note supersedes the thought
 * where the thought has not reached the terminal yet: a one-paragraph summary waits in its retained surface until its
 * entry ends. A thought that already printed rows stays, and the note follows it.
 */

/** The note's part, which also names the fragment that remembers what Mini wrote for it. */
export function progressNotePart(thought: FragmentRef): FragmentRef {
  return { messageID: thought.messageID, partID: thought.partID.replace(/^reasoning:/, "progress:") }
}

/** The note for the thought block THOUGHT, as the subagent inspector keeps it; undefined without a summary. */
export function progressNoteCommit(thought: FragmentRef, text: string): StreamCommit | undefined {
  const content = progressUpdateMarkdown(text, " ")
  if (!content) return
  return { kind: "assistant", source: "assistant", text: content, phase: "progress", ...progressNotePart(thought) }
}

/**
 * The scrollback commits that write the note for THOUGHT, or none when VISIBLE is false, the summary is empty, or
 * Mini already wrote it. The final commit ends the note's entry at once, so it prints while a tool runs or a question
 * waits, as no later entry would end it while tools are hidden.
 */
export function progressNoteCommits(
  fragments: FragmentReconciler,
  thought: FragmentRef,
  text: string,
  visible: boolean,
): StreamCommit[] {
  const commit = progressNoteCommit(thought, text)
  if (!commit) return []
  const update = fragments.project(progressNotePart(thought), commit.text, visible)
  if (!visible || update.previous === commit.text) return []
  return [commit, { ...commit, text: "", phase: "final" }]
}

/** Whether COMMIT writes the note for the thought that ACTIVE streams and has not printed, so the thought can go. */
export function progressNoteSupersedes(commit: StreamCommit, active: { commit: StreamCommit; rendered: boolean }) {
  const thought = active.commit
  return (
    !active.rendered &&
    commit.kind === "assistant" &&
    commit.phase === "progress" &&
    thought.kind === "reasoning" &&
    thought.messageID !== undefined &&
    thought.partID !== undefined &&
    commit.messageID === thought.messageID &&
    commit.partID === progressNotePart({ messageID: thought.messageID, partID: thought.partID }).partID
  )
}
