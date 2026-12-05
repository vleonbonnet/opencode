export * as ModelPreferenceStore from "./model-preference-store.js"

// The model choices that clients share, in the TUI's `<state>/model.json`: the models a user picked, newest first in
// `recent`, and the variant and speed picked for each. The server reads and writes it through the TUI's own
// repository, under the same lock, so a choice made in one client reaches every other.

import { Context, Effect, Layer, Schema } from "effect"
import path from "path"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Global } from "@opencode/util/global"
import {
  createModelPreferenceRepository,
  type ModelPreference,
  type ModelPreferenceModel,
} from "@opencode/util/model-preference"

export class WriteError extends Schema.TaggedError<WriteError>()("ModelPreferenceStore.WriteError", {
  message: Schema.String,
}) {
  static from(cause: unknown) {
    return new WriteError({ message: cause instanceof Error ? cause.message : String(cause) })
  }
}

export interface Interface {
  /** model.json now. A missing or unreadable file holds no preferences, as the TUI reads it. */
  readonly load: () => Effect.Effect<ModelPreference>
  /** Moves MODEL to the front of `recent`, as the TUI's model picker does. */
  readonly addRecent: (model: ModelPreferenceModel) => Effect.Effect<void, WriteError>
  /** Saves the variant picked for MODEL; none saves "default", which overrides an agent's configured variant. */
  readonly saveVariant: (model: ModelPreferenceModel, variant: string | undefined) => Effect.Effect<void, WriteError>
  /** Saves the speed picked for MODEL; none is its standard speed. */
  readonly saveSpeed: (model: ModelPreferenceModel, speed: string | undefined) => Effect.Effect<void, WriteError>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/ModelPreferenceStore") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const global = yield* Global.Service
    const repository = createModelPreferenceRepository(path.join(global.state, "model.json"))
    const write = (run: () => Promise<void>) => Effect.tryPromise({ try: run, catch: WriteError.from })
    return Service.of({
      // The repository reads outside the lock: writers replace the file atomically.
      load: () => Effect.promise(() => repository.load()),
      addRecent: (model) => write(() => repository.addRecent(model)),
      saveVariant: (model, variant) => write(() => repository.saveVariant(model, variant)),
      saveSpeed: (model, speed) => write(() => repository.saveSpeed(model, speed)),
    })
  }),
)

export const node = makeGlobalNode({ service: Service, layer, deps: [Global.node] })
