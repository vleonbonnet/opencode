import { expect } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-services"
import { Model } from "@opencode/core/model"
import { PluginReadiness } from "@opencode/core/plugin/readiness"
import { SdkPlugins } from "@opencode/core/plugin/sdk"
import { Provider } from "@opencode/core/provider"
import { Plugin } from "@opencode/plugin/effect"
import { AbsolutePath } from "@opencode/schema/schema"
import { Context, Deferred, Duration, Effect, Logger } from "effect"
import { tmpdirScoped } from "../../../core/test/fixture/tmpdir"
import { it } from "../../../core/test/lib/effect"
import { serveRoutes } from "../fixture/routes"

// Catalog reads wait for a Location's plugins to load and run, up to a bound, so a cold Location answers with what its
// plugins register instead of a partial catalog.

type Logged = { readonly message: string; readonly fields: Record<string, unknown> }

const capture = (logged: Logged[]) =>
  Logger.layer([
    Logger.make(({ logLevel, message }) => {
      const [text, fields] = Array.isArray(message) ? message : [message]
      if (logLevel !== "Warn" || typeof text !== "string" || !text.startsWith("plugins still loading")) return
      logged.push({ message: text, fields: (fields ?? {}) as Record<string, unknown> })
    }),
  ])

const location = (directory: string) => Location.Ref.make({ directory: AbsolutePath.make(directory) })

/** A plugin that waits before it registers a provider with one chat model and makes that model the default. */
const lateProvider = (id: string, before: Effect.Effect<void>) =>
  Plugin.define({
    id,
    effect: (ctx) =>
      Effect.gen(function* () {
        yield* before
        const providerID = Provider.ID.make(id)
        yield* ctx.provider.transform((editor) =>
          editor.add({
            info: { ...Provider.Info.empty(providerID), activation: "enabled" },
            models: [Model.Info.default(providerID, Model.ID.make("chat"))],
          }),
        )
        yield* ctx.model.transform((editor) => editor.default.set(providerID, Model.ID.make("chat")))
      }),
  })

const boot = Effect.fnUntraced(function* (bound?: Duration.Input) {
  const tmp = yield* tmpdirScoped("opencode-plugin-readiness-")
  const server = yield* serveRoutes(
    {
      database: { path: ":memory:" },
      models: { fetch: false },
      fs: { filewatcher: false },
      config: { directory: tmp.path, project: false },
    },
    bound ? [PluginReadiness.node.replace(PluginReadiness.configured({ bound }))] : [],
  )
  const get = (route: string) =>
    Effect.promise(async () => {
      const url = new URL(route, "http://opencode.local")
      url.searchParams.set("location[directory]", tmp.path)
      const response = await server.fetch(url)
      return { status: response.status, body: (await response.json()) as { readonly data: unknown } }
    })
  // Builds the Location's services, as the first request for it would; its plugins then load in the background.
  const create = Effect.void.pipe(
    Effect.provide(Context.get(server.context, LocationServiceMap.Service).get(location(tmp.path))),
  )
  return { directory: tmp.path, sdk: Context.get(server.context, SdkPlugins.Service), get, create, server }
})

const ids = (body: { readonly data: unknown }) =>
  (body.data as ReadonlyArray<{ readonly id: string; readonly providerID?: string }>).map((item) =>
    item.providerID ? `${item.providerID}/${item.id}` : item.id,
  )

it.live(
  "catalog reads made at once after a Location is created include the provider a slow plugin registers",
  () =>
    Effect.gen(function* () {
      const app = yield* boot()
      yield* app.sdk.register(lateProvider("late", Effect.sleep("300 millis")))
      yield* app.create
      const [models, providers, provider, fallback, last] = yield* Effect.all(
        [
          app.get("/api/model"),
          app.get("/api/provider"),
          app.get("/api/provider/late"),
          app.get("/api/model/default"),
          app.get("/api/experimental/model/last"),
        ],
        { concurrency: "unbounded" },
      )
      expect(ids(models.body)).toContain("late/chat")
      expect(ids(providers.body)).toContain("late")
      expect(provider.status).toBe(200)
      expect(fallback.body.data).toMatchObject({ providerID: "late", id: "chat" })
      expect(last.body.data).toEqual({ providerID: "late", id: "chat" })
    }),
  15_000,
)

it.live(
  "a plugin that never finishes costs reads one bound, and the warning names the Location and the plugin",
  () => {
    const logged: Logged[] = []
    return Effect.gen(function* () {
      const app = yield* boot("1 second")
      const release = yield* Deferred.make<void>()
      yield* app.sdk.register(lateProvider("stuck", Deferred.await(release)))
      const first = yield* app.get("/api/model")
      expect(first.status).toBe(200)
      expect(ids(first.body)).not.toContain("stuck/chat")
      expect(logged).toEqual([
        {
          message: "plugins still loading; answering with what is loaded",
          fields: expect.objectContaining({ directory: app.directory, plugins: ["stuck"], boundMs: 1000 }),
        },
      ])
      // The round's deadline has passed: later reads answer at once while the plugin is still loading, so no second
      // wait and no second warning.
      const second = yield* app.get("/api/provider")
      expect(ids(second.body)).not.toContain("stuck")
      expect(logged).toHaveLength(1)
      yield* Deferred.succeed(release, undefined)
    }).pipe(Effect.provide(capture(logged)))
  },
  15_000,
)

it.live(
  "the warning names a configured plugin whose module is still loading",
  () => {
    const logged: Logged[] = []
    return Effect.gen(function* () {
      const app = yield* boot("1 second")
      const file = path.join(app.directory, "plugin", "hang.ts")
      yield* Effect.promise(async () => {
        await fs.mkdir(path.dirname(file))
        await fs.writeFile(file, 'await new Promise(() => {})\nexport default { id: "hang", async setup() {} }\n')
      })
      expect((yield* app.get("/api/model")).status).toBe(200)
      expect(logged).toEqual([
        expect.objectContaining({ fields: expect.objectContaining({ directory: app.directory, plugins: [file] }) }),
      ])
    }).pipe(Effect.provide(capture(logged)))
  },
  15_000,
)

it.live(
  "a plugin that loads after the Location settled makes reads wait again, within the same bound",
  () => {
    const logged: Logged[] = []
    return Effect.gen(function* () {
      const app = yield* boot("1 second")
      yield* app.server.pluginsLoaded(app.directory)
      expect(ids((yield* app.get("/api/provider")).body)).not.toContain("later")

      const started = yield* Deferred.make<void>()
      yield* app.sdk.register(
        lateProvider("later", Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.sleep("300 millis")))),
      )
      yield* Deferred.await(started)
      expect(ids((yield* app.get("/api/provider")).body)).toContain("later")

      const stuck = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      yield* app.sdk.register(
        lateProvider("stuck", Deferred.succeed(stuck, undefined).pipe(Effect.andThen(Deferred.await(release)))),
      )
      yield* Deferred.await(stuck)
      expect(ids((yield* app.get("/api/provider")).body)).not.toContain("stuck")
      expect(logged).toEqual([
        expect.objectContaining({ fields: expect.objectContaining({ directory: app.directory, plugins: ["stuck"] }) }),
      ])
      yield* Deferred.succeed(release, undefined)
    }).pipe(Effect.provide(capture(logged)))
  },
  15_000,
)
