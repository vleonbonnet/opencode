export * as ModelLast from "./model-last.js"

// The model a Location runs when nothing names one: a session without a model whose agent pins none, a new session in
// a client, a plugin asking for the default. It is the model a user picked last in the Location's project, in any
// client, so that every client and the session runner start from the same one:
//
// 1. the configured default (`model` in config, or a plugin's), when this Location offers it;
// 2. else the model picked last in this project, kept in model-project.json, when this Location offers it; a project
//    that never picked one takes the model picked last anywhere, first in model.json's `recent`;
// 3. else that same model through another provider, as `claude-opus-5.5` on one provider is `claude-opus-5-5` or
//    `anthropic/claude-opus-5-5` on another;
// 4. else none when step 1 or 2 named a model, so that the turn fails visibly instead of running whatever was released
//    last, or a model picked for another project;
// 5. only when no model was ever named, the newest available model, as upstream picks it.
//
// A project's pick runs at the speed and with the variant picked with it. Any other answer runs at the speed and with
// the variant saved for it, as the TUI applies them to a model it starts a session on; a stand-in for another
// provider's model takes that model's variant when none is saved for itself. A project is what Project resolves a
// Location to, so that the worktrees and clones of one repository share their pick.
//
// Upstream's own default (#68099) follows the most recently updated session instead. Proposed upstream in
// https://github.com/anomalyco/opencode/issues/68794; drop this once upstream ships it.

import { Context, Effect, Layer, Option, Schema } from "effect"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import {
  modelPreferenceKey,
  normalizeModelVariant,
  type ModelPreference,
  type ModelPreferenceModel,
} from "@opencode/util/model-preference"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { Bus } from "./bus.js"
import { Location } from "./location.js"
import { ModelPreferenceStore } from "./model-preference-store.js"

/** The parts of Model's catalog the rule reads, as Model holds them. */
export interface Snapshot {
  readonly data: { readonly defaultModel?: { readonly providerID: Provider.ID; readonly modelID: Model.ID } }
  /** Every chat model, enabled or not, by provider. */
  readonly byProvider: ReadonlyMap<Provider.ID, ReadonlyMap<Model.ID, Model.Info>>
  /** The enabled chat models, newest release first. */
  readonly available: readonly Model.Info[]
}

export interface Selection {
  /** Whether a model was ever named: a configured default, or a model a user picked. */
  readonly chosen: boolean
  readonly model?: Model.Info
  readonly variant?: Model.VariantID
}

export class ModelUnavailableError extends Schema.TaggedError<ModelUnavailableError>()(
  "ModelLast.ModelUnavailableError",
  { providerID: Provider.ID, modelID: Model.ID },
) {
  override get message() {
    return `Model unavailable: ${this.providerID}/${this.modelID}`
  }
}

export class VariantUnavailableError extends Schema.TaggedError<VariantUnavailableError>()(
  "ModelLast.VariantUnavailableError",
  { providerID: Provider.ID, modelID: Model.ID, variant: Model.VariantID },
) {
  override get message() {
    return `Variant unavailable for ${this.providerID}/${this.modelID}: ${this.variant}`
  }
}

export interface Interface {
  /**
   * Model's layer hands over how to read its catalog, as only Model knows the configured default, and which models
   * take text. Until then, and for good where a test double stands in for Model, there is no catalog to apply the
   * rule to: nothing counts as chosen, and the Location's default is whatever Model answers.
   */
  readonly bind: (read: () => Effect.Effect<Snapshot>, text: (model: Model.Info) => boolean) => void
  /** The rule's answer over SNAPSHOT, or over the catalog now. */
  readonly select: (snapshot?: Snapshot) => Effect.Effect<Selection>
  /** The variant MODEL runs with as this Location's default. */
  readonly variant: (model: Model.Info) => Effect.Effect<Model.VariantID | undefined>
  /**
   * The variant each model this Location offers runs with when a client chooses it without one, by `providerID/id`:
   * the one picked with it in this project, else the one saved for it. A model without an entry runs its default.
   */
  readonly variants: () => Effect.Effect<Readonly<Record<string, Model.VariantID>>>
  /**
   * Records a user's pick of a model this Location offers, with its variant: as the pick of the Location's project,
   * and in model.json as the TUI's model picker records it. Tells clients that every Location's default may have
   * changed.
   */
  readonly record: (
    ref: Model.Ref,
  ) => Effect.Effect<void, ModelUnavailableError | VariantUnavailableError | ModelPreferenceStore.WriteError>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/ModelLast") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const store = yield* ModelPreferenceStore.Service
    const bus = yield* Bus.Service
    const location = yield* Location.Service
    let catalog: { read: () => Effect.Effect<Snapshot>; text: (model: Model.Info) => boolean } | undefined
    const answer = Effect.fnUntraced(function* (snapshot?: Snapshot) {
      const source = catalog
      if (!source) return undefined
      const value = snapshot ?? (yield* source.read())
      const preference = yield* store.load()
      const pick = yield* store.projectPick(location.project.id)
      return { value, preference, pick, selection: select(value, preference, source.text, pick) }
    })
    // The variant MODEL runs with when a client chooses it without one: the rule's own when it is the rule's answer,
    // the one picked with it when it is the project's pick, else the one saved for it.
    const runs = (
      current: {
        value: Snapshot
        preference: ModelPreference
        pick?: ModelPreferenceStore.ProjectPick
        selection: Selection
      },
      model: Model.Info,
    ) => {
      const named = modelPreferenceKey(key(model))
      const selected = current.selection.model
      if (selected && modelPreferenceKey(key(selected)) === named) return current.selection.variant
      if (current.pick && modelPreferenceKey(current.pick) === named) return pickedVariant(model, current.pick)
      return savedVariant(current.value, current.preference, model)
    }
    return Service.of({
      bind: (read, text) => {
        catalog = { read, text }
      },
      select: Effect.fn("ModelLast.select")(function* (snapshot?: Snapshot) {
        return (yield* answer(snapshot))?.selection ?? { chosen: false }
      }),
      variant: Effect.fn("ModelLast.variant")(function* (model: Model.Info) {
        const current = yield* answer()
        return current && runs(current, model)
      }),
      variants: Effect.fn("ModelLast.variants")(function* () {
        const current = yield* answer()
        if (!current) return {}
        return Object.fromEntries(
          current.value.available.flatMap((model) => {
            const variant = runs(current, model)
            return variant === undefined ? [] : [[modelPreferenceKey(key(model)), variant] as const]
          }),
        )
      }),
      record: Effect.fn("ModelLast.record")(function* (ref: Model.Ref) {
        const source = catalog
        const value = source ? yield* source.read() : undefined
        const model = value && find(value, { providerID: ref.providerID, modelID: ref.id })
        if (!value || !model) return yield* new ModelUnavailableError({ providerID: ref.providerID, modelID: ref.id })
        const variant = normalizeModelVariant(ref.variant)
        if (variant !== undefined && !model.variants.some((item) => item.id === variant))
          return yield* new VariantUnavailableError({
            providerID: ref.providerID,
            modelID: ref.id,
            variant: Model.VariantID.make(variant),
          })
        // The TUI saves a model's variant and speed under the model at its standard speed, which `recent` then names.
        const standard = standardSpeed(value, model)
        // The project's pick first: a client that hears of model.json's change asks again at once.
        yield* store.saveProjectPick(location.project.id, location.project.canonical, {
          ...key(model),
          ...(variant === undefined ? {} : { variant }),
        })
        yield* store.saveVariant(key(standard), variant)
        if (standard !== model || speeds(value, standard).length > 0)
          yield* store.saveSpeed(key(standard), model.experimental?.speed?.id)
        yield* store.addRecent(key(standard))
        // A global event: clients refresh every Location they show, as each one's default may move.
        yield* bus.publish(Model.Event.Updated, {}, { global: true })
      }),
    })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [ModelPreferenceStore.node, Bus.node, Location.node],
})

/**
 * Whether a model was named, for a service that may run without ModelLast: a hand-built layer in a test, where nothing
 * applies the rule.
 */
export const chosen = (last: Option.Option<Interface>) =>
  Option.isSome(last) ? last.value.select().pipe(Effect.map((selection) => selection.chosen)) : Effect.succeed(false)

/**
 * The rule above, over a catalog, model.json and PICK, the model the Location's project picked last; TEXT tells which
 * models take text, for step 5.
 */
export function select(
  snapshot: Snapshot,
  preference: ModelPreference,
  text: (model: Model.Info) => boolean,
  pick?: ModelPreferenceStore.ProjectPick,
): Selection {
  const named = [snapshot.data.defaultModel, pick ?? preference.recent[0]].flatMap((item) => (item ? [item] : []))
  const chosen = named.length > 0
  const entry = offered(snapshot, named) ?? standIn(snapshot, named)
  const model = entry?.model ?? (chosen ? undefined : snapshot.available.find(text))
  if (!model) return { chosen }
  if (pick && entry?.named === pick) return { chosen, model, variant: pickedVariant(model, pick) }
  const target = savedSpeed(snapshot, preference, model)
  return { chosen, model: target, variant: savedVariant(snapshot, preference, target, entry?.named) }
}

/** Whether two model IDs name the same model: case, a `vendor/` prefix, and `.` against `-` aside. */
export function sameModel(left: string, right: string) {
  return canonical(left) === canonical(right)
}

function canonical(id: string) {
  const lower = id.toLowerCase()
  return lower.slice(lower.lastIndexOf("/") + 1).replaceAll(".", "-")
}

function offered(snapshot: Snapshot, named: readonly ModelPreferenceModel[]) {
  return named.flatMap((ref) => {
    const model = find(snapshot, ref)
    return model ? [{ model, named: ref }] : []
  })[0]
}

function standIn(snapshot: Snapshot, named: readonly ModelPreferenceModel[]) {
  return named.flatMap((ref) => {
    const model = snapshot.available.find((item) => sameModel(item.id, ref.modelID))
    return model ? [{ model, named: ref }] : []
  })[0]
}

function find(snapshot: Snapshot, ref: ModelPreferenceModel) {
  const model = snapshot.byProvider.get(Provider.ID.make(ref.providerID))?.get(Model.ID.make(ref.modelID))
  return model?.enabled ? model : undefined
}

// A model's speeds are other models ("gpt-5.5-fast") whose `experimental.speed.base` names it.
function speeds(snapshot: Snapshot, model: Model.Info) {
  return Array.from(snapshot.byProvider.get(model.providerID)?.values() ?? []).filter(
    (item) => item.enabled && item.experimental?.speed?.base === model.id,
  )
}

function standardSpeed(snapshot: Snapshot, model: Model.Info) {
  const base = model.experimental?.speed?.base
  const standard = base && snapshot.byProvider.get(model.providerID)?.get(base)
  return standard?.enabled ? standard : model
}

function savedSpeed(snapshot: Snapshot, preference: ModelPreference, model: Model.Info) {
  const speed = preference.speed[modelPreferenceKey(key(model))]
  if (speed === undefined) return model
  return speeds(snapshot, model).find((item) => item.experimental?.speed?.id === speed) ?? model
}

// The TUI's order: the model at its standard speed, the model, its other speeds; then the model it stands in for.
function savedVariant(
  snapshot: Snapshot,
  preference: ModelPreference,
  model: Model.Info,
  named?: ModelPreferenceModel,
) {
  const standard = standardSpeed(snapshot, model)
  const saved = [standard, model, ...speeds(snapshot, standard)]
    .map(key)
    .concat(named ? [named] : [])
    .map((item) => preference.variant[modelPreferenceKey(item)])
    .find((value) => value !== undefined)
  const variant = normalizeModelVariant(saved)
  return offeredVariant(model, variant)
}

// A project's pick runs the variant picked with it, which a stand-in runs too when it offers it.
function pickedVariant(model: Model.Info, pick: ModelPreferenceStore.ProjectPick) {
  return offeredVariant(model, normalizeModelVariant(pick.variant))
}

function offeredVariant(model: Model.Info, variant: string | undefined) {
  return variant !== undefined && model.variants.some((item) => item.id === variant)
    ? Model.VariantID.make(variant)
    : undefined
}

function key(model: Model.Info): ModelPreferenceModel {
  return { providerID: model.providerID, modelID: model.id }
}
