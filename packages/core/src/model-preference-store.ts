export * as ModelPreferenceStore from "./model-preference-store.js"

// The model choices that clients share, in the TUI's `<state>/model.json`: the models a user picked, newest first in
// `recent`, and the variant and speed picked for each. The server reads and writes it through the TUI's own
// repository, under the same lock, so a choice made in one client reaches every other.
//
// The model each project picked last lives apart, in `<state>/model-project.json`, so that model.json keeps the TUI's
// format: an object keyed by project ID, each entry naming the model as picked, at its speed, the variant picked with
// it, none for the model's default, and the project's main checkout, for whoever reads the file.

import { Context, Effect, Layer, Option, Schema } from "effect"
import path from "path"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Flock } from "@opencode/util/flock"
import { Global } from "@opencode/util/global"
import {
  createModelPreferenceRepository,
  type ModelPreference,
  type ModelPreferenceModel,
} from "@opencode/util/model-preference"
import { readJson, writeJsonAtomic } from "@opencode/util/persistence"
import { isRecord } from "@opencode/util/record"

export class WriteError extends Schema.TaggedError<WriteError>()("ModelPreferenceStore.WriteError", {
  message: Schema.String,
}) {
  static from(cause: unknown) {
    return new WriteError({ message: cause instanceof Error ? cause.message : String(cause) })
  }
}

/** The model a project picked last, as picked: a model at a speed other than its standard is that speed's model. */
export interface ProjectPick extends ModelPreferenceModel {
  /** The variant picked with it; none runs the model's default. */
  readonly variant?: string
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
  /** The model PROJECT picked last; none when it picked none, or when model-project.json cannot be read. */
  readonly projectPick: (project: string) => Effect.Effect<ProjectPick | undefined>
  /** Saves PICK as the model PROJECT picked last; DIRECTORY, its main checkout, names it in the file. */
  readonly saveProjectPick: (project: string, directory: string, pick: ProjectPick) => Effect.Effect<void, WriteError>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/ModelPreferenceStore") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const global = yield* Global.Service
    const repository = createModelPreferenceRepository(path.join(global.state, "model.json"))
    const projects = path.join(global.state, "model-project.json")
    const write = (run: () => Promise<void>) => Effect.tryPromise({ try: run, catch: WriteError.from })
    const readProjects = () =>
      readJson<unknown>(projects)
        .catch(() => undefined)
        .then(decodeProjects)
    return Service.of({
      // The repository reads outside the lock: writers replace the file atomically.
      load: () => Effect.promise(() => repository.load()),
      addRecent: (model) => write(() => repository.addRecent(model)),
      saveVariant: (model, variant) => write(() => repository.saveVariant(model, variant)),
      saveSpeed: (model, speed) => write(() => repository.saveSpeed(model, speed)),
      projectPick: (project) =>
        Effect.promise(() =>
          readProjects().then((entries) => {
            const entry = entries[project]
            return entry && pickOf(entry)
          }),
        ),
      saveProjectPick: (project, directory, pick) =>
        write(() =>
          Flock.withLock(
            projects,
            async () =>
              writeJsonAtomic(projects, { ...(await readProjects()), [project]: { ...pickOf(pick), directory } }),
            { dir: path.join(global.state, "locks") },
          ),
        ),
    })
  }),
)

export const node = makeGlobalNode({ service: Service, layer, deps: [Global.node] })

const Entry = Schema.Struct({
  providerID: Schema.NonEmptyString,
  modelID: Schema.NonEmptyString,
  variant: Schema.optional(Schema.NonEmptyString),
  directory: Schema.optional(Schema.String),
})
const decodeEntry = Schema.decodeUnknownOption(Entry)

// An entry that does not decode is dropped, as model.json drops a model it cannot read.
function decodeProjects(value: unknown): Record<string, typeof Entry.Type> {
  if (!isRecord(value)) return {}
  return Object.fromEntries(
    Object.entries(value).flatMap(([project, entry]) =>
      Option.match(decodeEntry(entry), { onNone: () => [], onSome: (decoded) => [[project, decoded] as const] }),
    ),
  )
}

function pickOf(entry: ProjectPick): ProjectPick {
  return {
    providerID: entry.providerID,
    modelID: entry.modelID,
    ...(entry.variant === undefined ? {} : { variant: entry.variant }),
  }
}
