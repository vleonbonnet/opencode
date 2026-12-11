import fs from "node:fs/promises"
import path from "node:path"
import { $ } from "bun"
import { expect } from "bun:test"
import { Effect } from "effect"
import { Global } from "@opencode/util/global"
import { createModelPreferenceRepository } from "@opencode/util/model-preference"
import { initRepo } from "../../../core/test/fixture/git"
import { tmpdirScoped } from "../../../core/test/fixture/tmpdir"
import { it } from "../../../core/test/lib/effect"
import { serveRoutes } from "../fixture/routes"

it.live("serves and records the last model of a Location", () =>
  Effect.gen(function* () {
    const directory = (yield* tmpdirScoped("opencode-model-last-")).path
    const state = (yield* tmpdirScoped("opencode-model-last-state-")).path
    yield* Effect.promise(() =>
      fs.writeFile(
        path.join(directory, "opencode.json"),
        JSON.stringify({
          providers: {
            alpha: {
              package: "aisdk:@ai-sdk/openai-compatible",
              settings: { apiKey: "secret" },
              models: { first: { variants: [{ id: "high" }] }, second: {} },
            },
          },
        }),
      ),
    )
    const server = yield* serveRoutes(
      {
        database: { path: ":memory:" },
        config: { directory },
        fs: { filewatcher: false },
        models: { fetch: false },
      },
      [Global.node.replace(Global.layerWith({ config: directory, state }))],
    )
    yield* server.pluginsLoaded(directory)
    const request = (route: string, init?: { method: string; body: unknown }) =>
      Effect.promise(async () => {
        const url = new URL(route, "http://opencode.local")
        url.searchParams.set("location[directory]", directory)
        const response = await server.fetch(
          url,
          init && {
            method: init.method,
            headers: { "content-type": "application/json" },
            body: JSON.stringify(init.body),
          },
        )
        return { status: response.status, body: (await response.json()) as { data?: unknown; _tag?: string } }
      })
    const last = "/api/experimental/model/last"

    // Nothing was picked yet: the newest model, as model.default answers.
    const initial = yield* request(last)
    expect(initial.status).toBe(200)
    const fallback = (yield* request("/api/model/default")).body.data as { providerID: string; id: string }
    expect(initial.body.data).toEqual({ providerID: fallback.providerID, id: fallback.id })

    const recorded = yield* request(last, {
      method: "POST",
      body: { providerID: "alpha", id: "first", variant: "high" },
    })
    expect(recorded.status).toBe(200)
    expect(recorded.body.data).toEqual({ providerID: "alpha", id: "first", variant: "high" })
    expect((yield* request(last)).body.data).toEqual({ providerID: "alpha", id: "first", variant: "high" })
    expect((yield* request("/api/model/default")).body.data).toMatchObject({ providerID: "alpha", id: "first" })
    // As the TUI saved it, so a TUI starting now begins there too.
    const tui = createModelPreferenceRepository(path.join(state, "model.json"))
    expect((yield* Effect.promise(() => tui.load())).recent[0]).toEqual({ providerID: "alpha", modelID: "first" })
    expect(yield* Effect.promise(() => tui.resolveVariant({ providerID: "alpha", modelID: "first" }))).toBe("high")

    const missing = yield* request(last, { method: "POST", body: { providerID: "alpha", id: "missing" } })
    expect(missing.status).toBe(404)
    expect(missing.body._tag).toBe("ModelNotFoundError")
    const variant = yield* request(last, { method: "POST", body: { providerID: "alpha", id: "first", variant: "max" } })
    expect(variant.status).toBe(400)
    expect(variant.body._tag).toBe("InvalidRequestError")
  }),
)

it.live("keeps the last model of each project, which the worktrees of a repository share", () =>
  Effect.gen(function* () {
    const root = (yield* tmpdirScoped("opencode-model-project-")).path
    const [config, state, repository, worktree, other, fresh] = [
      "config",
      "state",
      "repository",
      "worktree",
      "other",
      "fresh",
    ].map((name) => path.join(root, name))
    yield* Effect.promise(async () => {
      await Promise.all([config, state, other, fresh].map((directory) => fs.mkdir(directory)))
      await fs.writeFile(
        path.join(config, "opencode.json"),
        JSON.stringify({
          providers: {
            alpha: {
              package: "aisdk:@ai-sdk/openai-compatible",
              settings: { apiKey: "secret" },
              models: { first: { variants: [{ id: "high" }] }, second: {} },
            },
          },
        }),
      )
      await initRepo(repository)
      await $`git worktree add --quiet ${worktree}`.cwd(repository).quiet()
    })
    const server = yield* serveRoutes(
      {
        database: { path: ":memory:" },
        config: { directory: config },
        fs: { filewatcher: false },
        models: { fetch: false },
      },
      [Global.node.replace(Global.layerWith({ config, state }))],
    )
    const request = (directory: string, route: string, body?: object) =>
      Effect.gen(function* () {
        yield* server.pluginsLoaded(directory)
        return yield* Effect.promise(async () => {
          const url = new URL(route, "http://opencode.local")
          url.searchParams.set("location[directory]", directory)
          const response = await server.fetch(
            url,
            body && { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) },
          )
          expect(response.status).toBe(200)
          return ((await response.json()) as { data?: unknown }).data
        })
      })
    const last = "/api/experimental/model/last"

    yield* request(repository, last, { providerID: "alpha", id: "first", variant: "high" })
    yield* request(other, last, { providerID: "alpha", id: "second" })
    expect(yield* request(repository, last)).toEqual({ providerID: "alpha", id: "first", variant: "high" })
    expect(yield* request(worktree, last)).toEqual({ providerID: "alpha", id: "first", variant: "high" })
    expect(yield* request(other, last)).toEqual({ providerID: "alpha", id: "second" })
    // A project that never picked one starts on the model picked last anywhere.
    expect(yield* request(fresh, last)).toEqual({ providerID: "alpha", id: "second" })
    // A model chosen without a variant runs the one its project picked, else the one saved for it.
    expect(yield* request(worktree, "/api/experimental/model/variants")).toEqual({ "alpha/first": "high" })
    expect(yield* request(other, "/api/experimental/model/variants")).toEqual({ "alpha/first": "high" })

    // A model picked in another client whose provider this Location lacks: no default, not the newest release. The
    // projects that picked one keep it.
    const tui = createModelPreferenceRepository(path.join(state, "model.json"))
    yield* Effect.promise(() => tui.addRecent({ providerID: "gone", modelID: "elsewhere" }))
    expect(yield* request(fresh, last)).toBeNull()
    expect(yield* request(fresh, "/api/model/default")).toBeNull()
    expect(yield* request(worktree, last)).toEqual({ providerID: "alpha", id: "first", variant: "high" })
  }),
)
