/** @jsxImportSource @opentui/solid */
import { testRender } from "@opentui/solid"
import { expect, test } from "bun:test"
import { mkdir } from "node:fs/promises"
import path from "node:path"
import { ClientProvider } from "../../src/context/client"
import { DataProvider, type FormWithLocation } from "../../src/context/data"
import { Keymap } from "../../src/context/keymap"
import { ThemeProvider } from "../../src/context/theme"
import { ConfigProvider } from "../../src/config"
import { FormPrompt } from "../../src/routes/session/form"
import { DialogProvider } from "../../src/ui/dialog"
import { ToastProvider } from "../../src/ui/toast"
import { emptyThemeSource, tmpdir } from "../fixture/fixture"
import { waitForHighlightedFrame } from "../fixture/frame"
import { TestTuiContexts } from "../fixture/tui-environment"
import { createTuiResolvedConfig } from "../fixture/tui-runtime"
import { createApi, createEventStream, createFetch } from "../fixture/tui-client"
import { bootSession, lineOf } from "./fixture/session-app"

const PAGE_UP = "\x1b[5~"
const PAGE_DOWN = "\x1b[6~"

const question = (body: string) =>
  ({
    id: "frm_question",
    sessionID: "ses_test",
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
  }) satisfies FormWithLocation

async function mount(root: string, form: FormWithLocation, width: number, height: number) {
  const state = path.join(root, "state")
  await mkdir(state, { recursive: true })
  const transport = createFetch(undefined, createEventStream())
  const app = await testRender(
    () => (
      <TestTuiContexts directory={root} paths={{ home: root, state, worktree: root }}>
        <ConfigProvider config={createTuiResolvedConfig()}>
          <Keymap.Provider>
            <ClientProvider api={createApi(transport.fetch)}>
              <DataProvider directory={process.cwd()}>
                <ThemeProvider mode="dark" source={emptyThemeSource}>
                  <ToastProvider>
                    <DialogProvider>
                      <FormPrompt form={form} />
                    </DialogProvider>
                  </ToastProvider>
                </ThemeProvider>
              </DataProvider>
            </ClientProvider>
          </Keymap.Provider>
        </ConfigProvider>
      </TestTuiContexts>
    ),
    { width, height, kittyKeyboard: true },
  )
  app.renderer.start()
  return app
}

test.each([44, 100])("at %i columns, a question's Markdown body renders in full before the question", async (width) => {
  await using tmp = await tmpdir()
  const app = await mount(
    tmp.path,
    question("## Deploy context\n\nStaging failed **twice**.\n\n- Logs: clean\n- Disk: full"),
    width,
    40,
  )
  try {
    const frame = await waitForHighlightedFrame(app, (frame) => frame.includes("Disk: full"))
    // Rendered Markdown: no heading marks or list dashes from the source.
    expect(frame).not.toContain("## Deploy")
    expect(frame).not.toContain("**twice**")
    expect(lineOf(frame, "Deploy context")).toBeLessThan(lineOf(frame, "Staging failed twice."))
    expect(lineOf(frame, "Staging failed twice.")).toBeLessThan(lineOf(frame, "Logs: clean"))
    expect(lineOf(frame, "Disk: full")).toBeLessThan(lineOf(frame, "Which target should I deploy?"))
    expect(lineOf(frame, "Which target should I deploy?")).toBeLessThan(lineOf(frame, "1. Staging"))
    // A body that fits needs no scrolling.
    expect(frame).not.toContain("pgup/pgdn")
  } finally {
    app.renderer.destroy()
  }
})

test.each([
  [44, 24],
  [100, 40],
])("at %ix%i, a long body scrolls while the question and its answers stay in view", async (width, height) => {
  await using tmp = await tmpdir()
  const lines = Array.from({ length: 40 }, (_, index) => `Finding ${String(index + 1).padStart(2, "0")}`)
  const app = await mount(tmp.path, question(lines.join("\n\n")), width, height)
  try {
    const first = await waitForHighlightedFrame(
      app,
      (frame) => frame.includes("Finding 01") && frame.includes("pgup/pgdn"),
    )
    for (const text of ["Which target should I deploy?", "1. Staging", "2. Production", "Type your own answer"])
      expect(first).toContain(text)
    expect(first).not.toContain("Finding 40")

    // Page down reaches the end of the body and leaves the answers in place.
    for (const _ of lines) app.mockInput.pressKey(PAGE_DOWN)
    const last = await waitForHighlightedFrame(app, (frame) => frame.includes("Finding 40"))
    expect(last).not.toContain("Finding 01")
    for (const text of ["Which target should I deploy?", "1. Staging", "2. Production"]) expect(last).toContain(text)
    expect(lineOf(last, "Finding 40")).toBeLessThan(lineOf(last, "Which target should I deploy?"))

    for (const _ of lines) app.mockInput.pressKey(PAGE_UP)
    await waitForHighlightedFrame(app, (frame) => frame.includes("Finding 01") && !frame.includes("Finding 40"))
  } finally {
    app.renderer.destroy()
  }
})

test("a field without a body renders the question alone", async () => {
  await using tmp = await tmpdir()
  const app = await mount(tmp.path, question(""), 80, 24)
  try {
    const frame = await waitForHighlightedFrame(app, (frame) => frame.includes("1. Staging"))
    // The question sits right under the title, with one gap row between them.
    expect(lineOf(frame, "Which target should I deploy?") - lineOf(frame, "Questions")).toBe(2)
  } finally {
    app.renderer.destroy()
  }
})

test.each([
  [44, 24],
  [120, 40],
])("in the session view at %ix%i, page keys scroll a long body rather than the transcript", async (width, height) => {
  const findings = Array.from({ length: 40 }, (_, index) => `Finding ${String(index + 1).padStart(2, "0")}`)
  await using app = await bootSession({
    messages: [
      { type: "user", id: "msg_user", text: "Deploy it", time: { created: 0 } },
      {
        type: "assistant",
        id: "msg_assistant",
        agent: "build",
        model: { providerID: "fixture", id: "fixture" },
        time: { created: 1 },
        content: [{ type: "text", text: Array.from({ length: 80 }, (_, index) => `Log ${index}`).join("\n\n") }],
      },
    ],
    forms: [question(findings.join("\n\n"))],
    width,
    height,
  })
  const first = await waitForHighlightedFrame(
    app.setup,
    (frame) => frame.includes("Finding 01") && frame.includes("pgup/pgdn"),
  )
  for (const text of ["Which target should I deploy?", "1. Staging", "2. Production"]) expect(first).toContain(text)
  for (const _ of findings) app.setup.mockInput.pressKey(PAGE_DOWN)
  const last = await waitForHighlightedFrame(app.setup, (frame) => frame.includes("Finding 40"))
  expect(last).not.toContain("Finding 01")
  expect(last).toContain("1. Staging")
  for (const _ of findings) app.setup.mockInput.pressKey(PAGE_UP)
  await waitForHighlightedFrame(app.setup, (frame) => frame.includes("Finding 01"))
  // The transcript kept following its end.
  expect(app.setup.captureCharFrame()).not.toContain("Jump to latest")
})
