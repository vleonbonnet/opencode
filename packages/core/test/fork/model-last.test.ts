import { describe, expect } from "bun:test"
import { DateTime, Effect, Exit, Fiber, Layer, Scope, Stream } from "effect"
import path from "path"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Location } from "@opencode/core/location"
import { Model } from "@opencode/core/model"
import { ModelLast } from "@opencode/core/model-last"
import { ModelPreferenceStore } from "@opencode/core/model-preference-store"
import { ModelResolver } from "@opencode/core/model-resolver"
import { Project } from "@opencode/core/project"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { Money } from "@opencode/schema/money"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Flock } from "@opencode/util/flock"
import { Global } from "@opencode/util/global"
import {
  createModelPreferenceRepository,
  decodeModelPreference,
  type ModelPreference,
} from "@opencode/util/model-preference"
import { location } from "../fixture/location"
import { withTempDir } from "../fixture/tmpdir"
import { it } from "../lib/effect"

const copilot = "github-copilot"
const gateway = "ai-gateway-anthropic"
const prodsec = "prodsec-gateway"
const fireworks = "fireworks-ai"

describe("ModelLast.select", () => {
  const text = Model.supportsText
  const empty = decodeModelPreference(undefined)

  it.effect("uses the configured default when the Location offers it", () =>
    Effect.sync(() => {
      const value = snapshot([info(copilot, "claude-opus-5.5"), info(fireworks, "inkling-2-mini", { released: 9 })], {
        providerID: copilot,
        modelID: "claude-opus-5.5",
      })
      const selection = ModelLast.select(value, preference({ recent: [ref(fireworks, "inkling-2-mini")] }), text)
      expect(selection).toMatchObject({ chosen: true, model: { providerID: copilot, id: "claude-opus-5.5" } })
    }),
  )

  it.effect("uses the model picked last, with its saved variant, ahead of newer releases", () =>
    Effect.sync(() => {
      const value = snapshot([
        info(prodsec, "claude-opus-5-5", { variants: ["low", "medium", "high"] }),
        info(fireworks, "inkling-2-mini", { released: 9 }),
      ])
      const selection = ModelLast.select(
        value,
        preference({
          recent: [ref(prodsec, "claude-opus-5-5"), ref(fireworks, "inkling-2-mini")],
          variant: { "prodsec-gateway/claude-opus-5-5": "medium" },
        }),
        text,
      )
      expect(selection).toEqual({ chosen: true, model: value.available[1], variant: Model.VariantID.make("medium") })
    }),
  )

  it.effect("drops a saved variant the model does not offer, and runs default with none", () =>
    Effect.sync(() => {
      const value = snapshot([info(prodsec, "claude-opus-5-5", { variants: ["high"] })])
      const run = (variant: string) =>
        ModelLast.select(
          value,
          preference({
            recent: [ref(prodsec, "claude-opus-5-5")],
            variant: { "prodsec-gateway/claude-opus-5-5": variant },
          }),
          text,
        ).variant
      expect(run("max")).toBeUndefined()
      expect(run("default")).toBeUndefined()
      expect(run("high")).toBe(Model.VariantID.make("high"))
    }),
  )

  it.effect("finds the model picked last through another provider, whatever its ID's case, vendor or dots", () =>
    Effect.sync(() => {
      const saved = preference({
        recent: [ref(copilot, "claude-opus-5.5")],
        variant: { "github-copilot/claude-opus-5.5": "high" },
      })
      const standIns = [
        info(gateway, "claude-opus-5-5", { variants: ["high"] }),
        info("secateur-gateway-anthropic", "Claude-Opus-5-5", { variants: ["high"] }),
        info(prodsec, "anthropic/claude-opus-5-5", { variants: ["high"] }),
        {
          ...info(prodsec, "claude-opus-5-5", { variants: ["high"] }),
          modelID: Model.ID.make("anthropic/claude-opus-5-5"),
        },
      ]
      for (const standIn of standIns) {
        const value = snapshot([
          info(copilot, "claude-opus-5.5", { enabled: false }),
          standIn,
          info(fireworks, "inkling-2-mini", { released: 9 }),
        ])
        expect(ModelLast.select(value, saved, text)).toEqual({
          chosen: true,
          model: standIn,
          variant: Model.VariantID.make("high"),
        })
      }
      // A variant the stand-in does not offer is dropped.
      const plain = info(gateway, "claude-opus-5-5")
      expect(ModelLast.select(snapshot([plain]), saved, text)).toEqual({
        chosen: true,
        model: plain,
        variant: undefined,
      })
      expect(ModelLast.sameModel("claude-opus-5.5", "claude-opus-5")).toBe(false)
    }),
  )

  it.effect("keeps a variant saved for the stand-in itself ahead of the one it stands in for", () =>
    Effect.sync(() => {
      const value = snapshot([info(gateway, "claude-opus-5-5", { variants: ["low", "high"] })])
      const selection = ModelLast.select(
        value,
        preference({
          recent: [ref(copilot, "claude-opus-5.5")],
          variant: { "github-copilot/claude-opus-5.5": "high", "ai-gateway-anthropic/claude-opus-5-5": "low" },
        }),
        text,
      )
      expect(selection.variant).toBe(Model.VariantID.make("low"))
    }),
  )

  it.effect("runs no model when the model named has no provider here, however new the others are", () =>
    Effect.sync(() => {
      const value = snapshot([info(fireworks, "inkling-2-mini", { released: 9 })])
      expect(ModelLast.select(value, preference({ recent: [ref(copilot, "claude-opus-5.5")] }), text)).toEqual({
        chosen: true,
      })
      // An unavailable configured default does not fall back to the newest release either.
      expect(
        ModelLast.select(snapshot(value.available, { providerID: copilot, modelID: "gone" }), empty, text),
      ).toEqual({ chosen: true })
    }),
  )

  it.effect("falls back from an unavailable configured default to the model picked last, then to stand-ins", () =>
    Effect.sync(() => {
      const configured = { providerID: copilot, modelID: "claude-opus-5.5" }
      const picked = preference({ recent: [ref(fireworks, "glm-5")] })
      const glm = info(fireworks, "glm-5")
      const opus = info(gateway, "claude-opus-5-5")
      const glmStandIn = info("zai", "GLM-5")
      expect(ModelLast.select(snapshot([opus, glm], configured), picked, text).model).toBe(glm)
      expect(ModelLast.select(snapshot([glmStandIn, opus], configured), picked, text).model).toBe(opus)
      expect(ModelLast.select(snapshot([glmStandIn], configured), picked, text).model).toBe(glmStandIn)
    }),
  )

  it.effect("runs the newest model that takes text only when no model was ever named, as upstream", () =>
    Effect.sync(() => {
      const video = {
        ...info(fireworks, "video", { released: 9 }),
        capabilities: { ...info(fireworks, "video").capabilities, input: ["text"], output: ["video"] },
      }
      const newest = info(fireworks, "inkling-2-mini", { released: 5, variants: ["high"] })
      const value = snapshot([video, newest, info(copilot, "claude-opus-5.5", { released: 1 })])
      expect(ModelLast.select(value, empty, text)).toEqual({ chosen: false, model: newest, variant: undefined })
      expect(
        ModelLast.select(value, preference({ variant: { "fireworks-ai/inkling-2-mini": "high" } }), text).variant,
      ).toBe(Model.VariantID.make("high"))
      expect(ModelLast.select(snapshot([]), empty, text)).toEqual({ chosen: false })
    }),
  )

  it.effect("runs the model picked last in the project, with its own variant and speed, ahead of any other pick", () =>
    Effect.sync(() => {
      const opus = info(copilot, "claude-opus-5.5", { variants: ["high", "xhigh"] })
      const base = info("openai", "gpt-5.5", { variants: ["low", "high"] })
      const fast = {
        ...info("openai", "gpt-5.5-fast", { variants: ["low", "high"] }),
        experimental: { speed: { base: base.id, id: "fast", faster: true } },
      }
      const value = snapshot([opus, base, fast])
      const saved = preference({
        recent: [ref(copilot, "claude-opus-5.5"), ref("openai", "gpt-5.5")],
        variant: { "github-copilot/claude-opus-5.5": "xhigh", "openai/gpt-5.5": "high" },
        speed: { "openai/gpt-5.5": "fast" },
      })
      expect(
        ModelLast.select(value, saved, text, { providerID: "openai", modelID: "gpt-5.5", variant: "low" }),
      ).toEqual({ chosen: true, model: base, variant: Model.VariantID.make("low") })
      // The project's default variant and standard speed stay its own, whatever was saved for the model elsewhere.
      expect(ModelLast.select(value, saved, text, { providerID: "openai", modelID: "gpt-5.5" })).toEqual({
        chosen: true,
        model: base,
        variant: undefined,
      })
      expect(
        ModelLast.select(value, saved, text, { providerID: "openai", modelID: "gpt-5.5-fast", variant: "high" }),
      ).toEqual({ chosen: true, model: fast, variant: Model.VariantID.make("high") })
      // A project that picked none runs the model picked last anywhere.
      expect(ModelLast.select(value, saved, text)).toEqual({
        chosen: true,
        model: opus,
        variant: Model.VariantID.make("xhigh"),
      })
      // The configured default still comes first.
      expect(
        ModelLast.select(snapshot([opus, base], { providerID: copilot, modelID: "claude-opus-5.5" }), saved, text, {
          providerID: "openai",
          modelID: "gpt-5.5",
        }).model,
      ).toBe(opus)
    }),
  )

  it.effect("runs a project's pick through another provider when its own is gone, never another pick", () =>
    Effect.sync(() => {
      const pick = { providerID: prodsec, modelID: "claude-mythos-5-2", variant: "high" }
      const saved = preference({ recent: [ref(copilot, "claude-opus-5.5")] })
      const opus = info(copilot, "claude-opus-5.5")
      const standIn = info(gateway, "claude-mythos-5-2", { variants: ["high"] })
      expect(ModelLast.select(snapshot([opus, standIn]), saved, text, pick)).toEqual({
        chosen: true,
        model: standIn,
        variant: Model.VariantID.make("high"),
      })
      // A variant the stand-in lacks runs its default.
      const plain = info(gateway, "claude-mythos-5-2")
      expect(ModelLast.select(snapshot([opus, plain]), saved, text, pick)).toEqual({
        chosen: true,
        model: plain,
        variant: undefined,
      })
      expect(ModelLast.select(snapshot([opus]), saved, text, pick)).toEqual({ chosen: true })
    }),
  )

  it.effect("runs the model at the speed saved for it, with the variant saved for its standard speed", () =>
    Effect.sync(() => {
      const base = info("openai", "gpt-5.5", { variants: ["high"] })
      const fast = {
        ...info("openai", "gpt-5.5-fast", { variants: ["high"] }),
        experimental: { speed: { base: base.id, id: "fast", faster: true } },
      }
      const selection = ModelLast.select(
        snapshot([base, fast]),
        preference({
          recent: [ref("openai", "gpt-5.5")],
          speed: { "openai/gpt-5.5": "fast" },
          variant: { "openai/gpt-5.5": "high" },
        }),
        text,
      )
      expect(selection).toEqual({ chosen: true, model: fast, variant: Model.VariantID.make("high") })
    }),
  )
})

describe("ModelLast", () => {
  it.live("reads and writes model.json as the TUI does, under the TUI's lock", () =>
    withState((state) =>
      Effect.gen(function* () {
        const file = path.join(state, "model.json")
        const tui = createModelPreferenceRepository(file)
        const last = yield* ModelLast.Service
        const models = yield* Model.Service
        yield* catalog([
          [prodsec, "claude-opus-5-5", ["medium", "high"]],
          [fireworks, "inkling-2-mini", []],
        ])
        yield* Effect.promise(() => Bun.write(file, JSON.stringify({ unrelated: { keep: true } })))
        yield* Effect.promise(() => tui.addRecent(ref(fireworks, "inkling-2-mini")))
        expect((yield* models.default())?.id).toBe(Model.ID.make("inkling-2-mini"))

        // A TUI holds the lock: the server's write waits for it, then keeps what the TUI wrote under it.
        const lease = yield* Effect.promise(() => Flock.acquire(file, { dir: path.join(state, "locks") }))
        let written = false
        const write = yield* pick(prodsec, "claude-opus-5-5", "medium").pipe(
          Effect.tap(() => Effect.sync(() => (written = true))),
          Effect.forkChild({ startImmediately: true }),
        )
        const held = yield* Effect.promise(() => Bun.file(file).json())
        yield* Effect.promise(() =>
          Bun.write(file, JSON.stringify({ ...held, speed: { "fireworks-ai/inkling-2-mini": "fast" } })),
        )
        // Long past Flock's first retry: a write that skipped the lock would be done.
        yield* Effect.sleep("300 millis")
        expect(written).toBe(false)
        yield* Effect.promise(() => lease.release())
        expect(Exit.isSuccess(yield* Fiber.await(write))).toBe(true)

        expect(yield* Effect.promise(() => Bun.file(file).json())).toEqual({
          unrelated: { keep: true },
          recent: [ref(prodsec, "claude-opus-5-5"), ref(fireworks, "inkling-2-mini")],
          favorite: [],
          variant: { "prodsec-gateway/claude-opus-5-5": "medium" },
          speed: { "fireworks-ai/inkling-2-mini": "fast" },
        })
        expect(yield* Effect.promise(() => tui.resolveVariant(ref(prodsec, "claude-opus-5-5")))).toBe("medium")
        expect(yield* last.select()).toMatchObject({
          model: { providerID: prodsec, id: "claude-opus-5-5" },
          variant: "medium",
        })
      }),
    ),
  )

  it.effect("records a pick as the TUI's model picker does, and tells clients of every Location", () =>
    withState((state) =>
      Effect.gen(function* () {
        const file = path.join(state, "model.json")
        const bus = yield* Bus.Service
        yield* catalog([
          [prodsec, "claude-opus-5-5", ["high"]],
          [fireworks, "inkling-2-mini", []],
        ])
        const events = yield* bus.subscribe(Model.Event.Updated).pipe(
          Stream.filter((event) => event.location === undefined),
          Stream.take(3),
          Stream.runCollect,
          Effect.forkChild({ startImmediately: true }),
        )
        yield* pick(prodsec, "claude-opus-5-5", "high")
        yield* pick(fireworks, "inkling-2-mini")
        yield* pick(prodsec, "claude-opus-5-5", "default")
        expect(yield* Effect.promise(() => Bun.file(file).json())).toEqual({
          recent: [ref(prodsec, "claude-opus-5-5"), ref(fireworks, "inkling-2-mini")],
          favorite: [],
          variant: { "prodsec-gateway/claude-opus-5-5": "default", "fireworks-ai/inkling-2-mini": "default" },
          speed: {},
        })
        expect((yield* Fiber.join(events)).length).toBe(3)

        expect((yield* pick(copilot, "claude-opus-5.5").pipe(Effect.flip))._tag).toBe("ModelLast.ModelUnavailableError")
        expect((yield* pick(prodsec, "claude-opus-5-5", "max").pipe(Effect.flip))._tag).toBe(
          "ModelLast.VariantUnavailableError",
        )
        expect((yield* Effect.promise(() => Bun.file(file).json())).variant).toEqual({
          "prodsec-gateway/claude-opus-5-5": "default",
          "fireworks-ai/inkling-2-mini": "default",
        })
      }),
    ),
  )

  it.effect("records a speed of a model as that model at that speed", () =>
    withState((state) =>
      Effect.gen(function* () {
        const providers = yield* Provider.Service
        const last = yield* ModelLast.Service
        yield* catalog([["openai", "gpt-5.5", ["high"]]])
        yield* providers.transform((editor) =>
          editor.models.update(Provider.ID.make("openai"), Model.ID.make("gpt-5.5-fast"), (model) => {
            model.variants = [{ id: Model.VariantID.make("high") }]
            model.experimental = { speed: { base: Model.ID.make("gpt-5.5"), id: "fast", faster: true } }
          }),
        )
        yield* pick("openai", "gpt-5.5-fast", "high")
        expect(yield* Effect.promise(() => Bun.file(path.join(state, "model.json")).json())).toEqual({
          recent: [ref("openai", "gpt-5.5")],
          favorite: [],
          variant: { "openai/gpt-5.5": "high" },
          speed: { "openai/gpt-5.5": "fast" },
        })
        expect(yield* last.select()).toMatchObject({ model: { id: "gpt-5.5-fast" }, variant: "high" })
        // Picking the model itself runs it at its standard speed again.
        yield* pick("openai", "gpt-5.5")
        expect(yield* last.select()).toMatchObject({ model: { id: "gpt-5.5" } })
      }),
    ),
  )

  it.live("keeps the model each project picked last, which its sessions and every client start on", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const state = tmp.path
        const models = [
          [copilot, "claude-opus-5.5", ["high", "xhigh"]],
          [prodsec, "claude-mythos-5-2", ["high", "max"]],
        ] as const
        const inProject = <A, E>(project: string, body: Effect.Effect<A, E, LayerNode.Output<typeof graph>>) =>
          catalog(models).pipe(Effect.andThen(body), Effect.provide(projectGraph(state, project)))
        const answer = (project: string) =>
          inProject(
            project,
            Effect.gen(function* () {
              const last = yield* ModelLast.Service
              const catalog = yield* Model.Service
              const runner = yield* SessionRunnerModel.Service
              const model = yield* catalog.default()
              const run = yield* runner.select(session(), catalog.available)
              return {
                providerID: model?.providerID,
                id: model?.id,
                variant: model && (yield* last.variant(model)),
                run: { providerID: run.info.providerID, id: run.info.id, variant: run.variant },
              }
            }),
          )
        const expected = (providerID: string, id: string, variant?: string) => {
          const model = {
            providerID: Provider.ID.make(providerID),
            id: Model.ID.make(id),
            variant: variant === undefined ? undefined : Model.VariantID.make(variant),
          }
          return { ...model, run: model }
        }

        yield* inProject("emacs", pick(copilot, "claude-opus-5.5", "xhigh"))
        yield* inProject("security", pick(prodsec, "claude-mythos-5-2", "high"))
        // Another project picks Opus at another effort: model.json now saves high for it.
        yield* inProject("other", pick(copilot, "claude-opus-5.5", "high"))
        expect(yield* answer("emacs")).toEqual(expected(copilot, "claude-opus-5.5", "xhigh"))
        expect(yield* answer("security")).toEqual(expected(prodsec, "claude-mythos-5-2", "high"))
        // A project that never picked one runs the model picked last anywhere, with the variant saved for it.
        expect(yield* answer("new")).toEqual(expected(copilot, "claude-opus-5.5", "high"))

        // The default effort picked in a project stays its own.
        yield* inProject("emacs", pick(copilot, "claude-opus-5.5"))
        expect(yield* answer("emacs")).toEqual(expected(copilot, "claude-opus-5.5"))
        expect(yield* Effect.promise(() => Bun.file(path.join(state, "model-project.json")).json())).toEqual({
          emacs: { providerID: copilot, modelID: "claude-opus-5.5", directory: path.join(state, "emacs") },
          security: {
            providerID: prodsec,
            modelID: "claude-mythos-5-2",
            variant: "high",
            directory: path.join(state, "security"),
          },
          other: {
            providerID: copilot,
            modelID: "claude-opus-5.5",
            variant: "high",
            directory: path.join(state, "other"),
          },
        })
      }),
    ),
  )

  it.live("tells the variant each model runs with when a client chooses it without one", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const models = [
          [copilot, "claude-opus-5.5", ["high", "xhigh"]],
          [prodsec, "claude-mythos-5-2", ["high", "max"]],
          [fireworks, "inkling-2-mini", []],
        ] as const
        const inProject = <A, E>(project: string, body: Effect.Effect<A, E, LayerNode.Output<typeof graph>>) =>
          catalog(models).pipe(Effect.andThen(body), Effect.provide(projectGraph(tmp.path, project)))
        const variants = (project: string) =>
          inProject(
            project,
            ModelLast.Service.use((last) => last.variants()).pipe(
              Effect.map((value): Record<string, string> => ({ ...value })),
            ),
          )
        yield* inProject("emacs", pick(copilot, "claude-opus-5.5", "xhigh"))
        yield* inProject("security", pick(prodsec, "claude-mythos-5-2", "high"))
        yield* inProject("other", pick(copilot, "claude-opus-5.5", "high"))
        // A project's own pick keeps its variant; any other model runs the one saved for it.
        expect(yield* variants("emacs")).toEqual({
          "github-copilot/claude-opus-5.5": "xhigh",
          "prodsec-gateway/claude-mythos-5-2": "high",
        })
        expect(yield* variants("security")).toEqual({
          "github-copilot/claude-opus-5.5": "high",
          "prodsec-gateway/claude-mythos-5-2": "high",
        })
        yield* inProject("security", pick(prodsec, "claude-mythos-5-2", "default"))
        expect(yield* variants("new")).toEqual({ "github-copilot/claude-opus-5.5": "high" })
      }),
    ),
  )

  it.live("drops what it cannot read in model-project.json, and keeps the rest when it writes", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const file = path.join(tmp.path, "model-project.json")
        const run = <A, E>(use: (store: ModelPreferenceStore.Interface) => Effect.Effect<A, E>) =>
          ModelPreferenceStore.Service.use(use).pipe(
            Effect.provide(
              AppNodeBuilder.build(LayerNode.group([ModelPreferenceStore.node]), [
                Global.node.replace(Global.layerWith({ state: tmp.path })),
              ]),
            ),
          )
        expect(yield* run((store) => store.projectPick("missing"))).toBeUndefined()
        yield* Effect.promise(() => Bun.write(file, "not json"))
        expect(yield* run((store) => store.projectPick("broken"))).toBeUndefined()
        yield* Effect.promise(() =>
          Bun.write(
            file,
            JSON.stringify({
              kept: { providerID: copilot, modelID: "claude-opus-5.5", variant: "high", directory: "/kept" },
              unnamed: { providerID: copilot },
              empty: { providerID: "", modelID: "claude-opus-5.5" },
            }),
          ),
        )
        expect(yield* run((store) => store.projectPick("kept"))).toEqual({
          providerID: copilot,
          modelID: "claude-opus-5.5",
          variant: "high",
        })
        expect(yield* run((store) => store.projectPick("unnamed"))).toBeUndefined()
        yield* run((store) =>
          store.saveProjectPick("added", "/added", { providerID: prodsec, modelID: "claude-mythos-5-2" }),
        )
        expect(yield* Effect.promise(() => Bun.file(file).json())).toEqual({
          kept: { providerID: copilot, modelID: "claude-opus-5.5", variant: "high", directory: "/kept" },
          added: { providerID: prodsec, modelID: "claude-mythos-5-2", directory: "/added" },
        })
      }),
    ),
  )
})

describe("session runner fallback", () => {
  it.effect("starts a session without a model on the model picked last, with its variant", () =>
    withState((state) =>
      Effect.gen(function* () {
        const runner = yield* SessionRunnerModel.Service
        const models = yield* Model.Service
        yield* catalog([
          [prodsec, "claude-opus-5-5", ["medium"]],
          [fireworks, "inkling-2-mini", [], 9],
        ])
        yield* prefer(state, {
          recent: [ref(prodsec, "claude-opus-5-5")],
          variant: { "prodsec-gateway/claude-opus-5-5": "medium" },
        })
        const selected = yield* runner.select(session(), models.available)
        expect(selected.info).toMatchObject({ providerID: prodsec, id: "claude-opus-5-5" })
        expect(selected.variant).toBe(Model.VariantID.make("medium"))
      }),
    ),
  )

  it.effect("runs a stand-in with the variant saved for the model it stands in for", () =>
    withState((state) =>
      Effect.gen(function* () {
        const runner = yield* SessionRunnerModel.Service
        const models = yield* Model.Service
        yield* catalog([[gateway, "claude-opus-5-5", ["high"]]])
        yield* prefer(state, {
          recent: [ref(copilot, "claude-opus-5.5")],
          variant: { "github-copilot/claude-opus-5.5": "high" },
        })
        const selected = yield* runner.select(session(), models.available)
        expect(selected.info).toMatchObject({ providerID: gateway, id: "claude-opus-5-5" })
        expect(selected.variant).toBe(Model.VariantID.make("high"))
      }),
    ),
  )

  it.effect("fails the turn visibly when the model picked last has no provider, instead of the newest release", () =>
    withState((state) =>
      Effect.gen(function* () {
        const runner = yield* SessionRunnerModel.Service
        const models = yield* Model.Service
        const resolver = yield* ModelResolver.Service
        yield* catalog([[fireworks, "inkling-2-mini", [], 9]])
        yield* prefer(state, { recent: [ref(copilot, "claude-opus-5.5")] })
        expect(yield* models.default()).toBeUndefined()
        expect(yield* resolver.fallback()).toBeUndefined()
        const failure = yield* runner.select(session(), models.available).pipe(Effect.flip)
        expect(failure).toBeInstanceOf(SessionRunnerModel.ModelNotSelectedError)
      }),
    ),
  )

  it.effect("runs the newest release when no model was ever picked, as upstream", () =>
    withState(() =>
      Effect.gen(function* () {
        const runner = yield* SessionRunnerModel.Service
        const models = yield* Model.Service
        yield* catalog([
          [prodsec, "claude-opus-5-5", []],
          [fireworks, "inkling-2-mini", [], 9],
        ])
        expect((yield* runner.select(session(), models.available)).info.id).toBe(Model.ID.make("inkling-2-mini"))
      }),
    ),
  )
})

const graph = LayerNode.group([
  Provider.node,
  Model.node,
  ModelLast.node,
  ModelResolver.node,
  SessionRunnerModel.node,
  Bus.node,
  Agent.node,
])

function withState<A, E>(body: (state: string) => Effect.Effect<A, E, LayerNode.Output<typeof graph> | Scope.Scope>) {
  return withTempDir((tmp) =>
    body(tmp.path).pipe(
      Effect.provide(
        AppNodeBuilder.build(graph, [
          Location.node.replace(
            Layer.succeed(Location.Service, Location.Service.of(location({ directory: AbsolutePath.make("test") }))),
          ),
          Global.node.replace(Global.layerWith({ state: tmp.path })),
        ]),
      ),
    ),
  )
}

/** The graph of a Location in PROJECT, whose main checkout is a directory of that name in STATE. */
function projectGraph(state: string, project: string) {
  const directory = AbsolutePath.make(path.join(state, project))
  return AppNodeBuilder.build(graph, [
    Location.node.replace(
      Layer.succeed(
        Location.Service,
        Location.Service.of({
          ...location({ directory }),
          project: { id: Project.ID.make(project), directory, canonical: directory },
        }),
      ),
    ),
    Global.node.replace(Global.layerWith({ state })),
  ])
}

function catalog(entries: ReadonlyArray<readonly [string, string, readonly string[], number?]>) {
  return Effect.gen(function* () {
    const providers = yield* Provider.Service
    yield* providers.transform((editor) => {
      for (const [providerID, id, variants, released] of entries) {
        editor.update(Provider.ID.make(providerID), (provider) => {
          provider.package = "@opencode/ai/providers/openai-compatible"
        })
        editor.models.update(Provider.ID.make(providerID), Model.ID.make(id), (model) => {
          model.time.released = released ?? 1
          model.variants = variants.map((variant) => ({ id: Model.VariantID.make(variant) }))
          model.cost = [
            {
              input: Money.USDPerMillionTokens.make(1),
              output: Money.USDPerMillionTokens.make(1),
              cache: { read: Money.USDPerMillionTokens.zero, write: Money.USDPerMillionTokens.zero },
            },
          ]
        })
      }
    })
  })
}

function pick(providerID: string, id: string, variant?: string) {
  return ModelLast.Service.use((last) =>
    last.record(
      Model.Ref.make({
        providerID: Provider.ID.make(providerID),
        id: Model.ID.make(id),
        ...(variant === undefined ? {} : { variant: Model.VariantID.make(variant) }),
      }),
    ),
  )
}

function prefer(state: string, input: Partial<ModelPreference>) {
  return Effect.promise(() => Bun.write(path.join(state, "model.json"), JSON.stringify(input)))
}

function session() {
  return Session.Info.make({
    id: Session.ID.make("ses_last_model"),
    projectID: Project.ID.global,
    title: "test",
    agent: Agent.ID.make("build"),
    cost: Money.USD.zero,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: DateTime.makeUnsafe(0), updated: DateTime.makeUnsafe(0) },
    location: Location.Ref.make({ directory: AbsolutePath.make("test") }),
  })
}

function ref(providerID: string, modelID: string) {
  return { providerID, modelID }
}

function preference(input: Partial<ModelPreference>) {
  return decodeModelPreference(input)
}

function info(
  providerID: string,
  id: string,
  options: { readonly released?: number; readonly variants?: readonly string[]; readonly enabled?: boolean } = {},
): Model.Info {
  return {
    ...Model.Info.default(Provider.ID.make(providerID), Model.ID.make(id)),
    time: { released: options.released ?? 0 },
    variants: (options.variants ?? []).map((variant) => ({ id: Model.VariantID.make(variant) })),
    enabled: options.enabled ?? true,
  }
}

function snapshot(
  models: readonly Model.Info[],
  defaultModel?: { providerID: string; modelID: string },
): ModelLast.Snapshot {
  const byProvider = new Map<Provider.ID, Map<Model.ID, Model.Info>>()
  for (const model of models)
    byProvider.set(model.providerID, new Map(byProvider.get(model.providerID)).set(model.id, model))
  return {
    data: {
      defaultModel: defaultModel && {
        providerID: Provider.ID.make(defaultModel.providerID),
        modelID: Model.ID.make(defaultModel.modelID),
      },
    },
    byProvider,
    available: models
      .filter((model) => model.enabled)
      .toSorted((left, right) => right.time.released - left.time.released),
  }
}
