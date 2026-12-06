export * as PluginReadiness from "./readiness.js"

// Fork: proposed upstream in https://github.com/anomalyco/opencode/issues/68793; drop this once upstream ships it.

import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Context, Deferred, Duration, Effect, Layer, Option } from "effect"
import { Location } from "../location.js"
import { Plugin } from "../plugin.js"
import { PluginLoading } from "./loading.js"

export interface Interface {
  /**
   * Waits until the Location's plugins have loaded and their effects have run, so a read sees what they registered.
   * Past the bound it logs the plugins still loading and returns, and later calls return at once until loading
   * settles. Work that a plugin forks into the background is not waited for.
   */
  readonly wait: Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/PluginReadiness") {}

/** How long reads wait for a Location's plugins before they answer with what is loaded. */
export const bound = Duration.seconds(30)

export const wait = Service.use((readiness) => readiness.wait)

const layer = (limit: Duration.Duration) =>
  Layer.effect(
    Service,
    Effect.gen(function* () {
      const plugins = yield* Plugin.Service
      const loading = yield* PluginLoading.Service
      const location = yield* Location.Service
      const scope = yield* Effect.scope
      // One deadline per loading round, counted from the round's first wait. Callers share it, so a stuck plugin costs
      // one bound rather than one per request. Loading that starts later, such as a config reload, starts a new round.
      let round: Deferred.Deferred<void> | undefined
      const start = () => {
        const current = Deferred.makeUnsafe<void>()
        round = current
        const release = Deferred.succeed(current, undefined)
        return plugins.awaitActivation.pipe(
          Effect.timeoutOption(limit),
          // Past the bound, its callers go on; the round stays until loading settles, so later callers answer at once.
          Effect.flatMap((settled) =>
            Option.isSome(settled)
              ? Effect.void
              : Effect.logWarning("plugins still loading; answering with what is loaded", {
                  directory: location.directory,
                  workspaceID: location.workspaceID,
                  plugins: loading.list(),
                  boundMs: Duration.toMillis(limit),
                }).pipe(Effect.andThen(release), Effect.andThen(plugins.awaitActivation)),
          ),
          Effect.ensuring(
            Effect.sync(() => {
              round = undefined
            }),
          ),
          Effect.ensuring(release),
          Effect.forkIn(scope, { startImmediately: true }),
          Effect.andThen(Deferred.await(current)),
        )
      }
      return Service.of({ wait: Effect.suspend(() => (round ? Deferred.await(round) : start())) })
    }),
  )

export function configured(options: { readonly bound?: Duration.Input } = {}) {
  return makeLocationNode({
    service: Service,
    layer: layer(Duration.fromInputUnsafe(options.bound ?? bound)),
    deps: [Plugin.node, PluginLoading.node, Location.node],
  })
}

export const node = configured()
