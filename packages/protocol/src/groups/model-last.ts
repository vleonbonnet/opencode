import { Model } from "@opencode/schema/model"
import { Location } from "@opencode/schema/location"
import { Schema } from "effect"
import { HttpApiEndpoint, OpenApi } from "effect/http-api"
import { InvalidRequestError, ModelNotFoundError, ServiceUnavailableError } from "../errors.js"
import { LocationQuery, locationQueryOpenApi } from "./location.js"

/** Fork: the model a user picked last in a project, in any client, as the default of each of its Locations. */
const LastModel = Schema.NullOr(Model.Ref).annotate({
  description:
    "The model this Location runs when nothing names one, with the variant to run it with, or null when it runs none.",
})

const rule =
  "It is the configured default model when this Location offers it; else the model a user picked last in this Location's project, in any client, when this Location offers it, a project that never picked one taking the model picked last anywhere (first in the TUI's model.json); else that same model through another provider, matching model IDs without case, a vendor/ prefix, or the difference between . and -. When a model was named but none of these is offered, there is no default, and a session without a model fails its turn instead of running another model. Only when no model was ever named is it the default upstream picks: the model of the most recently updated top-level session, else the newest available model. A project's pick runs with the variant picked with it; any other model with the variant saved for it, or for the model it stands in for. The worktrees and clones of a repository are one project. Clients refresh it on model.updated."

export const get = HttpApiEndpoint.get("model.last.get", "/api/experimental/model/last", {
  query: LocationQuery,
  success: Location.response(LastModel),
  error: ServiceUnavailableError,
})
  .annotateMerge(locationQueryOpenApi)
  .annotateMerge(
    OpenApi.annotations({
      identifier: "experimental.model.last.get",
      summary: "Get the last model",
      description: `Experimental: may change without compatibility guarantees. The model a new session in this Location starts on, as session runs and model.default pick it. ${rule}`,
    }),
  )

// Plain strings: the effect client types flattened payload fields only by schemas that carry an identifier.
const Choice = Schema.Struct({
  providerID: Schema.String.annotate({ description: "The model's provider." }),
  id: Schema.String.annotate({ description: "The model's ID in that provider's catalog." }),
  variant: Schema.optional(Schema.String).annotate({
    description: "The variant picked with it. None, or default, runs the model without one.",
  }),
})

export const set = HttpApiEndpoint.post("model.last.set", "/api/experimental/model/last", {
  query: LocationQuery,
  payload: Choice,
  success: Location.response(LastModel),
  error: [ModelNotFoundError, InvalidRequestError, ServiceUnavailableError],
})
  .annotateMerge(locationQueryOpenApi)
  .annotateMerge(
    OpenApi.annotations({
      identifier: "experimental.model.last.set",
      summary: "Record the last model",
      description:
        "Experimental: may change without compatibility guarantees. Record a user's pick of a model this Location offers. It becomes the pick of this Location's project, with its variant (none or default runs the model's default). It is also recorded as the TUI's model picker records it: the model moves to the front of the recently used models, and its variant is saved for it (none or default saves default). New sessions in the project then start on it in every client, as do those of projects that never picked one, and model.updated tells clients to refresh. Returns the Location's last model after the change. A model this Location does not offer is a 404, and a variant the model does not offer a 400.",
    }),
  )

// Plain strings: the generated clients type a record's values without the variant's brand.
const Variants = Schema.Record(Schema.String, Schema.String).annotate({
  description:
    "The variant each model this Location offers runs with when a client chooses the model without one, by providerID/id. A model without an entry runs its default.",
})

export const variants = HttpApiEndpoint.get("model.variants.get", "/api/experimental/model/variants", {
  query: LocationQuery,
  success: Location.response(Variants),
  error: ServiceUnavailableError,
})
  .annotateMerge(locationQueryOpenApi)
  .annotateMerge(
    OpenApi.annotations({
      identifier: "experimental.model.variants.get",
      summary: "Get the variants of chosen models",
      description:
        "Experimental: may change without compatibility guarantees. The variant, such as the reasoning effort, each model this Location offers runs with when a client chooses the model without naming one: the variant the last model runs with, for that model; the variant picked with this project's last model, for that model; else the variant saved for the model, as the TUI's model picker saves it. A model without an entry runs its default. Clients refresh it on model.updated.",
    }),
  )

export * as ModelLastEndpoint from "./model-last.js"
