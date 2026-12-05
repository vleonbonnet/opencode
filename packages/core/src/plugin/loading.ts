export * as PluginLoading from "./loading.js"

import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Context, Effect, Layer, Option } from "effect"

/**
 * The plugins of a Location that are loading now: a configured plugin while its module is imported or installed, and
 * any plugin while its effect runs. A wait that gives up on plugins names them from here.
 */
export interface Interface {
  readonly list: () => readonly string[]
  readonly track: (id: string) => <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/PluginLoading") {}

/**
 * Marks `id` as loading while `effect` runs. The plugin supervisor's fiber carries the service, and the registry
 * activates plugins on that fiber, so both module loads and plugin effects find it there. Elsewhere this does nothing.
 */
export const track =
  (id: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.serviceOption(Service).pipe(
      Effect.flatMap((loading) => (Option.isSome(loading) ? loading.value.track(id)(effect) : effect)),
    )

const layer = Layer.sync(Service, () => {
  const loading = new Set<string>()
  return Service.of({
    list: () => Array.from(loading),
    track: (id) => (effect) =>
      Effect.acquireUseRelease(
        Effect.sync(() => loading.add(id)),
        () => effect,
        () => Effect.sync(() => loading.delete(id)),
      ),
  })
})

export const node = makeLocationNode({ service: Service, layer, deps: [] })
