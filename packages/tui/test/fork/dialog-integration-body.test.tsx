/** @jsxImportSource @opentui/solid */
import type { FormFields } from "@opencode/client"
import { testRender } from "@opentui/solid"
import { expect, test } from "bun:test"
import { onMount } from "solid-js"
import { DialogIntegration } from "../../src/component/dialog-integration"
import { ConfigProvider } from "../../src/config"
import { ClientProvider } from "../../src/context/client"
import { DataProvider, useData } from "../../src/context/data"
import { Keymap } from "../../src/context/keymap"
import { LocationProvider } from "../../src/context/location"
import { ThemeProvider } from "../../src/context/theme"
import { DialogProvider, useDialog } from "../../src/ui/dialog"
import { ToastProvider } from "../../src/ui/toast"
import { emptyThemeSource } from "../fixture/fixture"
import { waitForHighlightedFrame } from "../fixture/frame"
import { createApi, createEventStream, createFetch, json } from "../fixture/tui-client"
import { TestTuiContexts } from "../fixture/tui-environment"
import { createTuiResolvedConfig } from "../fixture/tui-runtime"
import { lineOf } from "./fixture/session-app"

// After renderIntegration in test/cli/tui/dialog-integration.test.tsx, with no accounts so the method's form opens.
async function renderIntegration(form: FormFields) {
  const calls = createFetch((url, request) => {
    const directory = decodeURIComponent(request.headers.get("x-opencode-directory") ?? process.cwd())
    const location = { directory, project: { id: "proj_test", directory, canonical: directory } }
    if (url.pathname === "/api/integration")
      return json({
        location,
        data: [{ id: "openai", name: "OpenAI", methods: [{ type: "key", label: "API key", form }], connections: [] }],
      })
    if (url.pathname === "/api/model" || url.pathname === "/api/provider") return json({ location, data: [] })
  }, createEventStream())

  function Probe() {
    const data = useData()
    const dialog = useDialog()
    onMount(() => {
      void data.location.integration
        .sync()
        .then(() => dialog.replace(() => <DialogIntegration integrationID="openai" autoConnect />))
    })
    return null
  }

  const app = await testRender(
    () => (
      <TestTuiContexts>
        <ConfigProvider config={createTuiResolvedConfig()}>
          <Keymap.Provider>
            <ToastProvider>
              <ClientProvider api={createApi(calls.fetch)}>
                <DataProvider directory={process.cwd()}>
                  <LocationProvider>
                    <ThemeProvider mode="dark" source={emptyThemeSource}>
                      <DialogProvider>
                        <Probe />
                      </DialogProvider>
                    </ThemeProvider>
                  </LocationProvider>
                </DataProvider>
              </ClientProvider>
            </ToastProvider>
          </Keymap.Provider>
        </ConfigProvider>
      </TestTuiContexts>
    ),
    { width: 100, height: 30, kittyKeyboard: true },
  )
  app.renderer.start()
  return app
}

const body = "## Before you choose\n\nPick the region **closest** to you."

test("an integration's choice field shows its Markdown body before its question", async () => {
  const app = await renderIntegration([
    {
      type: "string",
      key: "region",
      title: "Region",
      description: "Which region?",
      body,
      custom: true,
      options: [
        { value: "eu", label: "Europe" },
        { value: "us", label: "United States" },
      ],
    },
  ])
  try {
    const frame = await waitForHighlightedFrame(app, (frame) => frame.includes("Which region?"))
    expect(frame).not.toContain("## Before")
    expect(lineOf(frame, "Before you choose")).toBeLessThan(lineOf(frame, "Pick the region closest to you."))
    expect(lineOf(frame, "Pick the region closest to you.")).toBeLessThan(lineOf(frame, "Which region?"))
    expect(lineOf(frame, "Which region?")).toBeLessThan(lineOf(frame, "1. Europe"))
  } finally {
    app.renderer.destroy()
  }
})

test("an integration's text field shows its Markdown body before its question", async () => {
  const app = await renderIntegration([
    { type: "string", key: "server", title: "Console URL", description: "Where is your console?", body },
  ])
  try {
    const frame = await waitForHighlightedFrame(app, (frame) => frame.includes("Where is your console?"))
    expect(lineOf(frame, "Before you choose")).toBeLessThan(lineOf(frame, "Pick the region closest to you."))
    expect(lineOf(frame, "Pick the region closest to you.")).toBeLessThan(lineOf(frame, "Where is your console?"))
  } finally {
    app.renderer.destroy()
  }
})
