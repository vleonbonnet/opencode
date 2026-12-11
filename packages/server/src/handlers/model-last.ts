import { Model } from "@opencode/core/model"
import { ModelLast } from "@opencode/core/model-last"
import { PluginReadiness } from "@opencode/core/plugin/readiness"
import { Provider } from "@opencode/core/provider"
import { InvalidRequestError, ModelNotFoundError, ServiceUnavailableError } from "@opencode/protocol/errors"
import { Effect } from "effect"
import { response } from "../location"

// Fork: the Location's last model, with the variant to run it with; null when the Location runs none.
// Both routes wait for the Location's plugins, which enable the providers the rule reads, as the catalog reads do.
const current = Effect.gen(function* () {
  yield* PluginReadiness.wait
  const models = yield* Model.Service
  const last = yield* ModelLast.Service
  const model = yield* models.default()
  if (!model) return null
  const variant = yield* last.variant(model)
  return { id: model.id, providerID: model.providerID, ...(variant === undefined ? {} : { variant }) }
})

export const get = () => response(current)

export const variants = () =>
  response(
    Effect.gen(function* () {
      yield* PluginReadiness.wait
      const last = yield* ModelLast.Service
      return yield* last.variants()
    }),
  )

export const set = (pick: { readonly providerID: string; readonly id: string; readonly variant?: string }) =>
  Effect.gen(function* () {
    yield* PluginReadiness.wait
    const last = yield* ModelLast.Service
    const ref = Model.Ref.make({
      providerID: Provider.ID.make(pick.providerID),
      id: Model.ID.make(pick.id),
      ...(pick.variant === undefined ? {} : { variant: Model.VariantID.make(pick.variant) }),
    })
    yield* last.record(ref).pipe(
      Effect.catchTag(
        "ModelLast.ModelUnavailableError",
        (error) =>
          new ModelNotFoundError({ providerID: error.providerID, modelID: error.modelID, message: error.message }),
      ),
      Effect.catchTag(
        "ModelLast.VariantUnavailableError",
        (error) => new InvalidRequestError({ message: error.message, field: "variant" }),
      ),
      Effect.catchTag(
        "ModelPreferenceStore.WriteError",
        (error) => new ServiceUnavailableError({ message: error.message, service: "model preferences" }),
      ),
    )
    return yield* response(current)
  })

export * as ModelLastHandler from "./model-last"
