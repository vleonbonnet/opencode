import { optional } from "@opencode/schema/schema"
import { Schema } from "effect"

/** Fork: what `session.active` tells beyond `type` about a running session. */
export const SessionActiveExperimental = Schema.Struct({
  waiting: Schema.Literal("question")
    .annotate({
      description:
        "Set while the session's only open work is waiting for the user's answer to a question. OpenCode can restart then without loss: the next server asks the question again, linked to the same tool call.",
    })
    .pipe(optional),
}).annotate({
  identifier: "SessionActive.Experimental",
  description: "Experimental: may change without compatibility guarantees.",
})
