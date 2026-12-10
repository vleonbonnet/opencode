import type { ModelInfo } from "@opencode/client"
import { createEffect, createSignal, on, onCleanup } from "solid-js"
import type { ModelPreference, ModelPreferenceModel } from "../model-preference"
import { useClient } from "./client"
import { useData } from "./data"
import { useLocation } from "./location"

type Answer = { readonly directory: string; readonly model?: ModelPreferenceModel & { variant?: string } }

/**
 * Fork: the model the server starts a session on in the current Location when nothing names one
 * (`GET /api/experimental/model/last`): the configured default, else the model last picked in the Location's project
 * in any client, else the model last picked anywhere when the project picked none, else that model through another
 * provider, else none. The TUI starts new sessions on it instead of walking its own recent models, so that it agrees
 * with every other client and with the session runner, and records its own picks there for the project.
 */
export function createLastModel(input: {
  /** model.json, whose changes can move the server's answer. */
  readonly repository: { readonly subscribe: (listener: () => void) => () => void }
  readonly preferences: Pick<ModelPreference, "recent">
  readonly configured: () => ModelPreferenceModel | undefined
  readonly models: () => readonly ModelInfo[] | undefined
}) {
  const client = useClient()
  const data = useData()
  const location = useLocation()
  const directory = () => (location.ref ?? data.location.default()).directory
  // Undefined until the server answers; "unsupported" when it cannot, as a server without the route.
  const [answer, setAnswer] = createSignal<Answer | "unsupported">()
  let generation = 0

  function refresh() {
    const attempt = ++generation
    const current = directory()
    client.api.experimental.model.last.get({ location: { directory: current } }).then(
      (result) => {
        if (attempt !== generation) return
        const model = result.data ?? undefined
        setAnswer({
          directory: current,
          model: model && { providerID: model.providerID, modelID: model.id, variant: model.variant },
        })
      },
      () => {
        if (attempt === generation) setAnswer("unsupported")
      },
    )
  }

  function current() {
    const value = answer()
    return value === "unsupported" || value?.directory !== directory() ? undefined : value
  }

  // The repository calls its listeners once on subscribing, which loads the first answer.
  onCleanup(input.repository.subscribe(refresh))
  createEffect(on(directory, refresh, { defer: true }))
  for (const type of ["model.updated", "provider.updated", "server.connected"] as const)
    onCleanup(client.event.on(type, () => refresh()))

  return {
    /** Whether the server answers. One that cannot leaves the TUI to walk its recent models, as upstream does. */
    supported: () => answer() !== "unsupported",
    /** The model to start a new session on: the server's answer, or none while it is pending. */
    fallback() {
      const value = current()
      if (!value) return undefined
      if (value.model) return value.model
      // The server runs no default here. Only when no model was ever named is the first model listed offered.
      if (input.configured() || input.preferences.recent.length > 0) return undefined
      const first = input.models()?.[0]
      return first && { providerID: first.providerID, modelID: first.id }
    },
    /**
     * What a new session starts on when MODEL is the server's answer itself, as `fallback` returned it: the model at
     * the speed and with the variant the server runs it, which may be the project's pick rather than what model.json
     * saved for the model. Undefined for any other model, even one with the same name.
     */
    selection(model: ModelPreferenceModel) {
      const value = current()?.model
      if (!value || value !== model) return undefined
      return { providerID: value.providerID, modelID: value.modelID, variant: value.variant }
    },
    /** The variant the server runs MODEL with, when MODEL is its answer. */
    variant(model: ModelPreferenceModel) {
      const selected = current()?.model
      return selected?.providerID === model.providerID && selected.modelID === model.modelID
        ? selected.variant
        : undefined
    },
    /**
     * Records SELECTION, a model picked here with the variant it runs, as the pick of the current Location's project,
     * as the other clients record theirs. A server that cannot records nothing.
     */
    record(selection: (ModelPreferenceModel & { variant?: string }) | undefined) {
      if (!selection || answer() === "unsupported") return
      void client.api.experimental.model.last
        .set({
          location: { directory: directory() },
          providerID: selection.providerID,
          id: selection.modelID,
          variant: selection.variant,
        })
        .catch(() => undefined)
    },
  }
}
