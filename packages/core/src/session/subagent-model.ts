export * as SubagentModel from "./subagent-model.js"

import { eq } from "drizzle-orm"
import { Context, Effect, Layer } from "effect"
import type { Model } from "@opencode/schema/model"
import { Node } from "@opencode/util/effect/app-node"
import type { LayerNode } from "@opencode/util/effect/layer-node"
import { Database } from "../database/database.js"
import { Session } from "../session.js"
import type { SessionSchema } from "./schema.js"
import { SubagentModelTable } from "./subagent-model.sql.js"

// A subagent that nothing gives a model runs its parent's. Upstream keeps that model for good, so a parent moved to
// another provider, as when one ran out of budget, still resumed its children on the old one. The table records the
// model a child took, and a follow-up moves a child still running it to the parent's current model. A model that the
// call, the child's agent or anyone else chooses for the child ends that.

interface Input {
  readonly child: SessionSchema.Info
  readonly parent: SessionSchema.Info
  /** The model the subagent call chose for the child: its own, or the configured model of the agent it named. */
  readonly chosen: Model.Ref | undefined
}

export interface Interface {
  /** After the subagent tool creates CHILD. */
  readonly created: (input: Input) => Effect.Effect<void>
  /** After the subagent tool switches CHILD's agent and model for a follow-up; CHILD is as it was before. */
  readonly continued: (input: Input) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SubagentModel") {}

/** Whether A and B name the same model, a missing variant being the default, as `Session.switchModel` compares. */
const same = (a: Model.Ref, b: Model.Ref) =>
  a.providerID === b.providerID && a.id === b.id && (a.variant ?? "default") === (b.variant ?? "default")

const make = Effect.gen(function* () {
  const db = (yield* Database.Service).db
  const sessions = yield* Session.Service

  const record = (sessionID: SessionSchema.ID, model: Model.Ref) =>
    db
      .insert(SubagentModelTable)
      .values({ session_id: sessionID, model })
      .onConflictDoUpdate({ target: SubagentModelTable.session_id, set: { model, time_updated: Date.now() } })
      .run()
      .pipe(Effect.orDie)

  return Service.of({
    created: Effect.fn("SubagentModel.created")(function* (input) {
      if (input.chosen !== undefined || input.parent.model === undefined) return
      yield* record(input.child.id, input.parent.model)
    }),
    continued: Effect.fn("SubagentModel.continued")(function* (input) {
      const inherited = (yield* db
        .select({ model: SubagentModelTable.model })
        .from(SubagentModelTable)
        .where(eq(SubagentModelTable.session_id, input.child.id))
        .get()
        .pipe(Effect.orDie))?.model
      if (inherited === undefined) return
      if (input.chosen !== undefined || input.child.model === undefined || !same(input.child.model, inherited)) {
        yield* db
          .delete(SubagentModelTable)
          .where(eq(SubagentModelTable.session_id, input.child.id))
          .run()
          .pipe(Effect.orDie)
        return
      }
      const model = input.parent.model
      if (model === undefined || same(model, inherited)) return
      // A child deleted meanwhile fails the prompt that follows, which reports it.
      yield* sessions
        .switchModel({ sessionID: input.child.id, model })
        .pipe(Effect.catchTag("Session.NotFoundError", () => Effect.void))
      yield* record(input.child.id, model)
    }),
  })
})

export const layer = Layer.effect(Service, make)

export const node: LayerNode.Provider<Service, never, typeof Node.tags.values.global> = Node.makeGlobalNode({
  service: Service,
  layer,
  deps: [Database.node, Session.node],
})
