import { Model } from "@opencode/core/model"
import { Effect } from "effect"
import { HttpApiBuilder } from "effect/http-api"
import { Api } from "../api"
import { response } from "../location"

import { PluginReadiness } from "@opencode/core/plugin/readiness"
import { ModelLastHandler } from "./model-last"

export const ModelHandler = HttpApiBuilder.group(Api, "server.model", (handlers) =>
  Effect.gen(function* () {
    return handlers
      .handle(
        "model.list",
        Effect.fnUntraced(function* (ctx) {
          yield* PluginReadiness.wait
          const models = yield* Model.Service
          return yield* response(models.available(ctx.query.types))
        }),
      )
      .handle("model.last.get", ModelLastHandler.get)
      .handle("model.last.set", (ctx) => ModelLastHandler.set(ctx.payload))
      .handle("model.variants.get", ModelLastHandler.variants)
      .handle(
        "model.default",
        Effect.fnUntraced(function* () {
          yield* PluginReadiness.wait
          const models = yield* Model.Service
          return yield* response(models.default())
        }),
      )
  }),
)
