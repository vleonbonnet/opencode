/** @jsxImportSource @opentui/solid */
import { afterEach, expect, test } from "bun:test"
import { MockTreeSitterClient, createTestRenderer, type TestRenderer } from "@opentui/core/testing"
import { testRender } from "@opentui/solid"
import { RunFooter } from "../../../src/mini/footer"
import { RunFormBody } from "../../../src/mini/footer.form"
import { formBodyRows } from "../../../src/mini/form-body"
import { RunScrollbackStream } from "../../../src/mini/scrollback.surface"
import { RUN_THEME_FALLBACK } from "../../../src/mini/theme"
import type { MiniFormRequest, StreamCommit } from "../../../src/mini/types"
import { createTuiResolvedConfig } from "../../fixture/tui-runtime"
import { canonicalToolPart } from "../../mini/fixture/tool-part"

const PAGE_UP = "\x1b[5~"
const PAGE_DOWN = "\x1b[6~"

const request = (body: string): MiniFormRequest => ({
  id: "frm_question",
  sessionID: "ses_1",
  title: "Questions",
  metadata: { kind: "question" },
  fields: [
    {
      key: "q0",
      type: "string",
      title: "Target",
      description: "Which target should I deploy?",
      body,
      custom: true,
      options: [
        { value: "Staging", label: "Staging" },
        { value: "Production", label: "Production" },
      ],
    },
  ],
})

async function renderForm(body: string, width: number, height: number) {
  const app = await testRender(
    () => (
      <RunFormBody
        request={request(body)}
        theme={RUN_THEME_FALLBACK.footer}
        block={RUN_THEME_FALLBACK.block}
        onReply={() => {}}
        onCancel={() => {}}
      />
    ),
    { width, height, kittyKeyboard: true },
  )
  return app
}

async function settle(app: Awaited<ReturnType<typeof renderForm>>) {
  await app.renderOnce()
  await Bun.sleep(0)
  await app.renderOnce()
  await app.renderOnce()
}

function lineOf(frame: string, text: string) {
  return frame.split("\n").findIndex((line) => line.includes(text))
}

test.each([40, 80])(
  "at %i columns, the footer form renders a question's Markdown body before the question",
  async (width) => {
    const app = await renderForm("## Deploy context\n\nStaging failed **twice**.\n\n- Disk: full", width, 24)
    try {
      await settle(app)
      const frame = app.captureCharFrame()
      expect(frame).not.toContain("## Deploy")
      expect(frame).not.toContain("**twice**")
      expect(lineOf(frame, "Deploy context")).toBeLessThan(lineOf(frame, "Staging failed twice."))
      expect(lineOf(frame, "Staging failed twice.")).toBeLessThan(lineOf(frame, "Disk: full"))
      expect(lineOf(frame, "Disk: full")).toBeLessThan(lineOf(frame, "Which target should I deploy?"))
      expect(lineOf(frame, "Which target should I deploy?")).toBeLessThan(lineOf(frame, "1. Staging"))
    } finally {
      app.renderer.destroy()
    }
  },
)

test("a body longer than the footer scrolls with the form", async () => {
  const findings = Array.from({ length: 30 }, (_, index) => `Finding ${String(index + 1).padStart(2, "0")}`)
  const app = await renderForm(findings.join("\n\n"), 60, 16)
  try {
    await settle(app)
    for (const _ of findings) app.mockInput.pressKey(PAGE_UP)
    await settle(app)
    expect(app.captureCharFrame()).toContain("Finding 01")
    for (const _ of findings) app.mockInput.pressKey(PAGE_DOWN)
    await settle(app)
    const frame = app.captureCharFrame()
    expect(frame).not.toContain("Finding 01")
    expect(frame).toContain("Finding 30")
    expect(frame).toContain("Which target should I deploy?")
  } finally {
    app.renderer.destroy()
  }
})

test("the footer grows by the rows the tallest body needs", () => {
  const view = (body: string) => ({ type: "form" as const, request: request(body) })
  expect(formBodyRows({ type: "prompt" }, 80)).toBe(0)
  expect(formBodyRows(view(""), 80)).toBe(0)
  // Three source lines, a gap and a margin.
  expect(formBodyRows(view("One\n\nTwo"), 80)).toBe(6)
  // A line twice the width of the form takes two rows.
  expect(formBodyRows(view("x".repeat(148)), 80)).toBe(5)
})

const active: TestRenderer[] = []

afterEach(async () => {
  for (const renderer of active.splice(0)) {
    renderer.destroy()
    await renderer.closed
  }
})

test.each([
  [60, 50],
  [40, 20],
])("at %ix%i, Mini's footer grows for a body as far as the terminal allows", async (width, height) => {
  const app = await createTestRenderer({
    width,
    height,
    screenMode: "split-footer",
    footerHeight: 4,
    kittyKeyboard: true,
  })
  active.push(app.renderer)
  const footer = new RunFooter(app.renderer, {
    directory: () => "/project",
    findFiles: async () => [],
    agents: [],
    references: [],
    agent: undefined,
    modelLabel: "GPT-5",
    model: undefined,
    variant: undefined,
    first: false,
    theme: RUN_THEME_FALLBACK,
    tuiConfig: createTuiResolvedConfig(),
    miniSettings: {
      current: {
        thinking: "hide",
        tools: "hide",
        shell_output: "hide",
        turn_summary: "hide",
        footer: "show",
        splash: "hide",
        work_spinner: "block-soft-slide",
        mono: false,
      },
    },
    onPermissionReply: () => {},
    onFormReply: () => {},
    onFormCancel: () => {},
    onEditorOpen: async () => undefined,
    subscribeThemeSignal: () => () => {},
  })
  const show = async (body: string) => {
    footer.event({
      type: "stream.view",
      view: { type: "form", request: { ...request(body), id: `frm_${body.length}` } },
    })
    for (const _ of [0, 1, 2]) {
      await app.renderOnce()
      await Bun.sleep(0)
    }
    return app.renderer.footerHeight
  }
  try {
    const plain = await show("")
    const findings = Array.from({ length: 12 }, (_, index) => `Finding ${String(index + 1).padStart(2, "0")}`)
    const tall = await show(`## Deploy context\n\n${findings.join("\n")}`)
    // 14 source lines, the gap before the question and the margin.
    expect(tall).toBe(Math.min(height, plain + 14 + 3))
    const frame = app.captureCharFrame()
    if (height < 50) return expect(frame).toContain("Which target should I deploy?")
    // With room, the whole body shows above the question and its answers.
    for (const text of ["Deploy context", "Finding 01", "Finding 12", "Which target should I deploy?", "1. Staging"])
      expect(frame).toContain(text)
    expect(lineOf(frame, "Finding 12")).toBeLessThan(lineOf(frame, "Which target should I deploy?"))
  } finally {
    footer.destroy()
  }
})

test.each([false, true])(
  "the answered question's transcript row shows its body before the question (mono=%p)",
  async (mono) => {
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
    const scrollback = new RunScrollbackStream(out.renderer, RUN_THEME_FALLBACK, { treeSitterClient, mono })
    const input = {
      questions: [
        {
          question: "Which target should I deploy?",
          header: "Target",
          body: "## Deploy context\n\nStaging failed twice.",
          options: [{ label: "Staging" }],
        },
      ],
    }
    const commit = (phase: StreamCommit["phase"], state: Parameters<typeof canonicalToolPart>[1]): StreamCommit => ({
      kind: "tool",
      text: "",
      phase,
      source: "tool",
      partID: "call_question",
      messageID: "msg_question",
      tool: "question",
      toolState: phase === "final" ? "completed" : "running",
      part: canonicalToolPart("question", state, "call_question"),
    })
    try {
      await scrollback.append(commit("start", { status: "running", input, metadata: {} }))
      await scrollback.append(
        commit("final", {
          status: "completed",
          input,
          metadata: { answers: [["Staging"]] },
          content: [{ type: "text", text: "" }],
        }),
      )
      // oxlint-disable-next-line no-restricted-globals -- OpenTUI does not expose its external-output queue publicly.
      const queue = Reflect.get(out.renderer, "externalOutputQueue") as {
        claim(): Array<{ snapshot: { getRealCharBytes(lines?: boolean): Uint8Array; destroy(): void } }>
      }
      const claimed = queue.claim()
      const text = claimed.map((item) => new TextDecoder().decode(item.snapshot.getRealCharBytes(true))).join("")
      claimed.forEach((item) => item.snapshot.destroy())
      expect(text).toContain("Deploy context")
      expect(text.indexOf("Staging failed twice.")).toBeGreaterThan(text.indexOf("Deploy context"))
      expect(text.indexOf("Which target should I deploy?")).toBeGreaterThan(text.indexOf("Staging failed twice."))
      expect(text.indexOf("Staging", text.indexOf("Which target"))).toBeGreaterThan(text.indexOf("Which target"))
    } finally {
      scrollback.destroy()
    }
  },
)
