import { expect, test } from "bun:test"
import path from "node:path"
import { createModelPreferenceRepository } from "../../src/model-preference"
import { model, renderLocal } from "../fixture/local"
import { directory, json } from "../fixture/tui-client"

const route = "/api/experimental/model/last"

test("starts a new session on the server's last model, with its variant, instead of its own recent models", async () => {
  const server = lastModel({ providerID: "provider", id: "second", variant: "high" })
  await using setup = await renderLocal({
    models: [model("first"), model("second", ["low", "high"]), model("third")],
    preferences: { recent: [{ providerID: "provider", modelID: "first" }] },
    fetch: server.fetch,
  })
  await until(() => setup.local.model.selection()?.modelID === "second")
  expect(setup.local.model.selection()).toEqual({ providerID: "provider", modelID: "second", variant: "high" })
  expect(server.locations).toContain(directory)
})

test("starts on the server's answer whole, ahead of the variant and speed model.json saved for the model", async () => {
  const server = lastModel({ providerID: "provider", id: "second", variant: "high" })
  await using setup = await renderLocal({
    models: [
      model("first"),
      model("second", ["low", "high"]),
      {
        ...model("second-fast", ["low", "high"]),
        experimental: { speed: { base: "second", id: "fast", faster: true } },
      },
    ],
    // Saved for another project: the server's answer is this one's pick.
    preferences: { variant: { "provider/second": "low" }, speed: { "provider/second": "fast" } },
    fetch: server.fetch,
  })
  await until(() => setup.local.model.selection()?.modelID === "second")
  expect(setup.local.model.selection()).toEqual({ providerID: "provider", modelID: "second", variant: "high" })
})

test("records the picks made here for the project of the current Location", async () => {
  const server = lastModel({ providerID: "provider", id: "first" })
  await using setup = await renderLocal({
    models: [model("first"), model("second", ["low", "high"])],
    fetch: server.fetch,
  })
  await until(() => setup.local.model.current()?.modelID === "first")
  setup.local.model.set({ providerID: "provider", modelID: "second" }, { recent: true })
  await until(() => server.picks.length === 1)
  expect(server.picks[0]).toEqual({ location: directory, body: { providerID: "provider", id: "second" } })
  await until(() => setup.local.model.current()?.modelID === "second")
  setup.local.model.variant.set("high")
  await until(() => server.picks.length === 2)
  expect(server.picks[1]).toEqual({
    location: directory,
    body: { providerID: "provider", id: "second", variant: "high" },
  })
})

test("follows the server's answer when models change and when model.json changes", async () => {
  const server = lastModel({ providerID: "provider", id: "first" })
  await using setup = await renderLocal({
    models: [model("first"), model("second"), model("third")],
    preferences: { recent: [{ providerID: "provider", modelID: "first" }] },
    fetch: server.fetch,
  })
  await until(() => setup.local.model.current()?.modelID === "first")

  server.answer = { providerID: "provider", id: "second" }
  setup.events.emit({ id: "evt_model_updated", type: "model.updated", created: 1, data: {} })
  await until(() => setup.local.model.current()?.modelID === "second")

  // Another client picked a model: the TUI hears of it through model.json.
  server.answer = { providerID: "provider", id: "third" }
  await createModelPreferenceRepository(path.join(setup.state, "model.json")).addRecent({
    providerID: "provider",
    modelID: "third",
  })
  await until(() => setup.local.model.current()?.modelID === "third")
})

test("offers no model when the server runs none for a model picked before", async () => {
  const server = lastModel({ providerID: "provider", id: "first" })
  await using setup = await renderLocal({
    models: [model("first"), model("second")],
    preferences: { recent: [{ providerID: "provider", modelID: "gone" }] },
    fetch: server.fetch,
  })
  await until(() => setup.local.model.current()?.modelID === "first")
  server.answer = null
  setup.events.emit({ id: "evt_provider_updated", type: "provider.updated", created: 1, data: {} })
  await until(() => setup.local.model.current() === undefined)
  expect(setup.local.model.available()).toBe(false)
})

test("offers the first model listed only when no model was ever picked", async () => {
  const server = lastModel(null)
  await using setup = await renderLocal({
    models: [model("first"), model("second")],
    fetch: server.fetch,
  })
  await until(() => setup.local.model.current() !== undefined)
  expect(setup.local.model.current()?.modelID).toBe("first")
})

test("walks its recent models as before when the server has no last model route", async () => {
  await using setup = await renderLocal({
    models: [model("first"), model("second")],
    preferences: {
      recent: [
        { providerID: "provider", modelID: "missing" },
        { providerID: "provider", modelID: "second" },
      ],
    },
    fetch: (url) => (url.pathname === route ? new Response("Not Found", { status: 404 }) : undefined),
  })
  await until(() => setup.local.model.current() !== undefined)
  expect(setup.local.model.current()?.modelID).toBe("second")
})

// Answers as the server does for one project: a pick recorded becomes its answer.
function lastModel(answer: { providerID: string; id: string; variant?: string } | null) {
  const server = {
    answer,
    locations: [] as string[],
    picks: [] as { location: string; body: { providerID: string; id: string; variant?: string } }[],
    async fetch(url: URL, request: Request) {
      if (url.pathname !== route) return
      const location = url.searchParams.get("location[directory]") ?? directory
      if (request.method === "POST") {
        const body = (await request.json()) as { providerID: string; id: string; variant?: string }
        server.picks.push({ location, body })
        server.answer = body
        return json({ location: { directory: location }, data: server.answer })
      }
      server.locations.push(location)
      return json({ location: { directory: location }, data: server.answer })
    },
  }
  return server
}

async function until(condition: () => boolean) {
  const started = Date.now()
  while (!condition()) {
    if (Date.now() - started > 2_000) throw new Error("Timed out waiting for the last model")
    await Bun.sleep(10)
  }
}
