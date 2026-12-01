import { afterEach, expect, test } from "bun:test"
import { MockTreeSitterClient, createTestRenderer, type TestRenderer } from "@opentui/core/testing"
import { RunScrollbackStream } from "../../../src/mini/scrollback.surface"
import { RUN_THEME_FALLBACK } from "../../../src/mini/theme"
import type { StreamCommit } from "../../../src/mini/types"

type ClaimedCommit = {
  snapshot: { height: number; getRealCharBytes(addLineBreaks?: boolean): Uint8Array; destroy(): void }
}

const decoder = new TextDecoder()
const active: TestRenderer[] = []

afterEach(async () => {
  for (const renderer of active.splice(0)) {
    renderer.destroy()
    await renderer.closed
  }
})

// As test/mini/scrollback.surface.test.ts reads what reached the terminal.
function printed(renderer: TestRenderer) {
  // oxlint-disable-next-line no-restricted-globals -- OpenTUI does not expose its external-output queue publicly.
  const queue = Reflect.get(renderer, "externalOutputQueue") as { claim(): ClaimedCommit[] }
  const commits = queue.claim()
  const text = commits.map((commit) => decoder.decode(commit.snapshot.getRealCharBytes(true))).join("")
  commits.forEach((commit) => commit.snapshot.destroy())
  return text.replace(/ +\n/g, "\n")
}

async function setup(mono = false) {
  const out = await createTestRenderer({
    width: 80,
    screenMode: "split-footer",
    footerHeight: 6,
    externalOutputMode: "capture-stdout",
    consoleMode: "disabled",
  })
  active.push(out.renderer)
  const treeSitterClient = new MockTreeSitterClient({ autoResolveTimeout: 0 })
  treeSitterClient.setMockResult({ highlights: [] })
  return {
    renderer: out.renderer,
    scrollback: new RunScrollbackStream(out.renderer, RUN_THEME_FALLBACK, { treeSitterClient, mono }),
  }
}

const ids = { messageID: "msg_assistant" }
const thought = (text: string): StreamCommit => ({
  kind: "reasoning",
  source: "reasoning",
  phase: "progress",
  text,
  partID: "reasoning:0",
  ...ids,
})
const note = (text: string, phase: StreamCommit["phase"]): StreamCommit => ({
  kind: "assistant",
  source: "assistant",
  phase,
  text,
  partID: "progress:0",
  ...ids,
})

test.each([false, true])(
  "the note replaces a one-paragraph thought that has not reached the terminal (mono=%p)",
  async (mono) => {
    const out = await setup(mono)
    try {
      await out.scrollback.append(thought("Thinking: Checking the deploy"))
      await out.scrollback.append(thought(" log."))
      expect(printed(out.renderer)).toBe("")

      await out.scrollback.append(note("_Progress update (summary):_ Checking the deploy log.", "progress"))
      await out.scrollback.append(note("", "final"))
      const text = printed(out.renderer)
      expect(text).toContain("Progress update (summary): Checking the deploy log.")
      expect(text).not.toContain("Thinking")
      expect(text.match(/Checking the deploy log/g)).toHaveLength(1)
    } finally {
      out.scrollback.destroy()
    }
  },
)

test("a thought that already printed rows stays, and the note follows it", async () => {
  const out = await setup()
  try {
    await out.scrollback.append(thought("Thinking: First paragraph.\n\nSecond paragraph."))
    expect(printed(out.renderer)).toContain("First paragraph.")

    await out.scrollback.append(note("_Progress update (summary):_ First paragraph.\n\nSecond paragraph.", "progress"))
    await out.scrollback.append(note("", "final"))
    const text = printed(out.renderer)
    // The rest of the thought, then the whole note.
    expect(text.indexOf("Second paragraph.")).toBeLessThan(text.indexOf("Progress update (summary)"))
    expect(text).toContain("Progress update (summary): First paragraph.")
  } finally {
    out.scrollback.destroy()
  }
})

test("a note for another block leaves the streaming thought alone", async () => {
  const out = await setup()
  try {
    await out.scrollback.append(thought("Thinking: Still thinking"))
    await out.scrollback.append({
      ...note("_Progress update (summary):_ Earlier note", "progress"),
      partID: "progress:1",
    })
    await out.scrollback.complete()
    const text = printed(out.renderer)
    expect(text).toContain("Thinking: Still thinking")
    expect(text).toContain("Progress update (summary): Earlier note")
  } finally {
    out.scrollback.destroy()
  }
})
