export * as McpPool from "./pool.js"

import type { AuthProvider } from "@modelcontextprotocol/client"
import type { Mcp } from "@opencode/schema/mcp"
import { CrossSpawnSpawner } from "@opencode/util/cross-spawn-spawner"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { httpFetch } from "@opencode/util/effect/app-node-platform"
import {
  Cause,
  Context,
  Deferred,
  Effect,
  Exit,
  Fiber,
  FiberSet,
  Latch,
  Layer,
  Schema,
  Scope,
  Semaphore,
  Stream,
} from "effect"
import { FetchHttpClient } from "effect/http"
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner"
import { KeyedMutex } from "../effect/keyed-mutex.js"
import { Database } from "../database/database.js"
import { EnvironmentHost } from "../environment/host.js"
import { Environment } from "../environment/index.js"
import { SharedCache } from "../shared-cache.js"
import { canonicalJson } from "../util/canonical-json.js"
import type { McpClient } from "./client.js"
import { McpConnection } from "./connection.js"
import { McpResilience } from "./resilience.js"
import { McpTarget } from "./target.js"

export interface Input extends Omit<McpConnection.Input, "endpointLoads" | "shared"> {
  /**
   * Run once per start: what tells this connection apart from every other one to the same server (see `key`),
   * and the OAuth provider to open it with. Both come from one credential selection, so a slot's key and the
   * account it connects as can't disagree.
   */
  readonly select: Effect.Effect<Selection>
}

export interface Selection {
  readonly key: string
  readonly authProvider: Effect.Effect<AuthProvider | undefined>
}

export interface Interface {
  /**
   * A Location's connection to a server that may be shared. Each start joins the connection other
   * Locations hold under the same key, or opens it, and each stop lets go of it; the last to let go
   * closes it. A server that negotiates the legacy protocol, or that answers but refuses or breaks the
   * pooled handshake, is never shared: the Location connects on its own, exactly as it would unpooled,
   * and every later start for that key skips straight to that.
   *
   * A refusal counts only when a connection like a Location's own gets through where the shared one did not.
   * Otherwise, and for any other failure, the connection stays shared with its holders: the next start of any of
   * them tries again for all of them, and each hears how it went.
   */
  readonly connection: (input: Input) => McpConnection.Connection
  /** Prunes expired saved tool listings once for this pool. */
  readonly maintenance: Effect.Effect<void>
  /** Serializes unshared remote endpoint handshakes across Locations on the same host. */
  readonly endpointLoads: KeyedMutex.KeyedMutex<string>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/McpPool") {}

/**
 * Everything that could make two connections behave differently, so only identical ones are shared.
 * The server's name is left out; each Location keeps its own. Secrets appear only as fingerprints.
 * Each mapping below names every field of what it keys, so a new field fails to compile until it is
 * keyed or left out on purpose with `null`.
 */
type RemoteKey = Omit<McpConnection.Spec, "name" | "directory" | "target"> & {
  readonly config: Mcp.RemoteConfig
  /** The active OAuth credential's ID, which a token refresh keeps and a sign-in replaces. */
  readonly credential: string | undefined
}

type LocalKey = Omit<McpConnection.Spec, "name" | "directory" | "target"> & {
  readonly config: Mcp.LocalConfig
  /** The directory the server runs in, as `McpStdio.resolveCwd` resolves it for the spawn. */
  readonly cwd: string
}

export const key = (input: RemoteKey | LocalKey) => {
  const spec = {
    clientInfo: input.clientInfo ?? null,
    skills: input.skills ?? false,
    apps: input.apps ?? false,
  } satisfies Record<keyof Omit<McpConnection.Spec, "name" | "directory" | "target">, Schema.Json>
  const timeout = {
    startup: input.config.timeout?.startup ?? null,
    catalog: input.config.timeout?.catalog ?? null,
    execution: input.config.timeout?.execution ?? null,
  } satisfies Record<keyof Mcp.TimeoutConfig, Schema.Json>
  // `disabled` and `pool` decide whether this connection opens, not how it behaves.
  const common = {
    type: input.config.type,
    timeout,
    protocol: input.config.protocol ?? "auto",
    // Fork: the server's catalog line, which names it to the model and leaves the connection alone.
    description: null,
    disabled: null,
    pool: null,
  }
  if ("credential" in input) {
    const oauth = input.config.oauth
    return canonicalJson({
      ...spec,
      ...common,
      credential: input.credential ?? null,
      url: input.config.url,
      headers: fingerprint(input.config.headers),
      oauth:
        oauth === false
          ? false
          : ({
              client_id: oauth?.client_id ?? null,
              client_secret: fingerprint(oauth?.client_secret),
              scope: oauth?.scope ?? null,
              callback_port: oauth?.callback_port ?? null,
              redirect_uri: oauth?.redirect_uri ?? null,
              auth_server_metadata_url: oauth?.auth_server_metadata_url ?? null,
            } satisfies Record<keyof Mcp.OAuthConfig, Schema.Json>),
      // A remote server's URL gains ?codemode=false unless Code Mode is off.
      codemode: input.config.codemode !== false,
      // Servers that use an identity are never pooled, so the key leaves it out and stays as it was.
    } satisfies Record<Exclude<keyof Mcp.RemoteConfig, "identity"> | "credential", Schema.Json>)
  }
  // Only Locations on this host share local servers, so the execution plane is always the host.
  return canonicalJson({
    ...spec,
    ...common,
    plane: "host",
    command: input.config.command,
    // Where the configured `cwd` resolves to, so equal paths written differently still match.
    cwd: input.cwd ?? null,
    environment: fingerprint(input.config.environment),
    // Decides how this Location exposes the tools, not how the connection behaves.
    codemode: null,
  } satisfies Record<keyof Mcp.LocalConfig | "plane", Schema.Json>)
}

function fingerprint(secret: string | Readonly<Record<string, string>> | undefined) {
  if (secret === undefined || (typeof secret === "object" && Object.keys(secret).length === 0)) return null
  return SharedCache.fingerprint(typeof secret === "string" ? secret : canonicalJson(secret))
}

// A Location holding a shared connection. The pool reaches Locations only through the holders
// registered right now, never through the one that opened the connection.
interface Holder {
  readonly authProvider: Effect.Effect<AuthProvider | undefined>
  readonly elicitation: McpClient.ElicitationHandler["create"]
  readonly closed: (failure: McpConnection.Failure, snapshot: McpConnection.Snapshot) => void
  readonly changed: (kind: McpConnection.Kind) => void
  // Fork: how the slot's later attempts went, told to a holder once it has seen how the one it joined went.
  readonly connected: (connection: McpConnection.Connection) => void
  readonly failed: (failed: Failed) => void
  /** The server turned out not to be shareable, so the holder connects on its own. */
  readonly unshared: () => void
  observing: boolean
}

// Fork: a failed attempt of the shared connection. `refusal` says why connecting the same way again would fail the
// same way: "answered" when the server was reached but refused or broke the handshake.
interface Failed {
  readonly failure: McpConnection.Failure
  readonly refusal?: "answered" | "missing"
}

interface Slot {
  readonly connection: ReturnType<typeof McpConnection.make>
  readonly holders: Set<Holder>
  readonly lock: Semaphore.Semaphore
  // What the Location that opened the slot connects to.
  readonly spec: McpConnection.Spec
  // The attempt in flight, settled when it ends however it ends.
  attempt?: Deferred.Deferred<void>
  start?: Fiber.Fiber<void>
  connected: boolean
  // Why the last attempt failed or the connection closed, until one connects.
  failed?: Failed
  // The server can't be shared after all; its holders connect on their own.
  unshared: boolean
}

type Mode =
  | { readonly _tag: "Idle" }
  | { readonly _tag: "Joining"; readonly claim: Scope.Closeable; readonly holder: Holder }
  | {
      readonly _tag: "Shared"
      readonly claim: Scope.Closeable
      readonly released: Latch.Latch
      readonly holder: Holder
      readonly connection: McpConnection.Connection
      readonly raw: McpClient.Connection
      readonly client: McpClient.Connection
    }
  | { readonly _tag: "Private"; readonly connection: McpConnection.Connection }

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const scope = yield* Effect.scope
    const run = yield* FiberSet.makeRuntime<never, void, never>()
    const hostCapability = yield* EnvironmentHost.Service
    const spawner = yield* ChildProcessSpawner
    const host = hostCapability.available ? Environment.local(spawner) : Environment.bare(spawner)
    const fetch = yield* FetchHttpClient.Fetch
    const database = yield* Database.Service
    const maintenance = yield* Effect.cached(McpResilience.prune(database))
    const slots = new Map<string, Slot>()
    const endpointLoads = KeyedMutex.makeUnsafe<string>()
    // Keys whose server refused the pooled handshake or negotiated legacy. Kept for the life of the process.
    // Legacy ones' private connections skip the 2026-07-28 probe; a refusal proves nothing about the
    // protocol, so those keep the configured one.
    const unpoolable = new Map<string, "refused" | "legacy">()
    // Names of local servers already warned about for having no cwd, which keeps each project's folder in the key.
    const unfixed = new Set<string>()

    // Takes only the spec from the Location that opens it: the connection outlives that Location's claim.
    const open = (key: string, spec: McpConnection.Spec) => {
      const slot: Slot = {
        holders: new Set(),
        lock: Semaphore.makeUnsafe(1),
        spec,
        connected: false,
        unshared: false,
        connection: McpConnection.make({
          spec,
          endpointLoads,
          shared: true,
          // Every holder of a key presents the same credential, so any of them can build the provider.
          authProvider: Effect.suspend(() => slot.holders.values().next().value?.authProvider ?? Effect.undefined),
          elicitation: {
            // Elicitations a request carries reach that request's Location. Any other one, which the
            // server could not tie to a request, goes to every holder and the first answer wins; the
            // others are interrupted, which cancels their forms.
            create: (request) =>
              Effect.suspend(() => {
                const holders = Array.from(slot.holders)
                if (holders.length === 0) return Effect.succeed({ action: "cancel" as const })
                return Effect.raceAll(holders.map((holder) => holder.elicitation(request)))
              }),
            complete: () => Effect.void,
          },
          environment: host,
          fetch,
          scope,
          lock: (effect) => slot.lock.withPermit(effect),
          callbacks: run,
          fork: run,
          events: {
            connecting: Effect.void,
            connected: Effect.suspend(() => {
              slot.connected = true
              slot.failed = undefined
              notify(slot, (holder) => holder.connected(slot.connection))
              return Effect.void
            }),
            failed: (failure, refusal) => fail(key, slot, { failure, refusal }),
            legacy: (version) =>
              Effect.gen(function* () {
                detach(key, slot)
                unpoolable.set(key, "legacy")
                yield* Effect.logWarning("mcp pool ignored: server speaks an older protocol", {
                  server: spec.name,
                  version,
                })
                unshare(slot)
              }),
            settled: Effect.void,
            closed: (failure) =>
              Effect.gen(function* () {
                slot.failed = { failure }
                detach(key, slot)
                const holders = Array.from(slot.holders)
                slot.holders.clear()
                const snapshot = {
                  tools: slot.connection.tools,
                  instructions: slot.connection.client?.instructions,
                  skills: slot.connection.skills,
                }
                yield* slot.connection.stop
                for (const holder of holders) holder.closed(failure, snapshot)
              }),
            changed: (kind) =>
              Effect.sync(() => {
                if (slot.connected) for (const holder of slot.holders) holder.changed(kind)
              }),
          },
        }),
      }
      slots.set(key, slot)
      return slot
    }

    // The attempt's events record how it went on the slot and tell the holders.
    const connect = (key: string, slot: Slot) =>
      slot.connection.start.pipe(
        slot.lock.withPermit,
        // An attempt that dies still fails every holder; one interrupted has no holder left to tell.
        Effect.onError((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.void
            : fail(key, slot, { failure: { status: "failed", error: String(Cause.squash(cause)) } }),
        ),
      )

    // Marks an attempt in flight at once, so a start meanwhile waits for it rather than begin another.
    const begin = (key: string, slot: Slot) => {
      const settled = Deferred.makeUnsafe<void>()
      slot.attempt = settled
      return connect(key, slot).pipe(
        Effect.ensuring(
          Effect.suspend(() => {
            if (slot.attempt === settled) slot.attempt = undefined
            return Deferred.succeed(settled, undefined)
          }),
        ),
      )
    }

    // A server that answered but refused the pooled handshake, such as one that wants roots, may still accept the
    // Location's own connection. Only a connection like that getting through shows the refusal is about sharing.
    // Otherwise the server failed for everyone, as one that is unreachable does, and the slot stays theirs.
    const fail = (key: string, slot: Slot, failed: Failed) =>
      Effect.gen(function* () {
        if (failed.refusal === "answered" && (yield* acceptsOwn(slot))) {
          detach(key, slot)
          unpoolable.set(key, "refused")
          yield* Effect.logWarning("mcp pool ignored: server refused the shared connection", {
            server: slot.spec.name,
            error: failed.failure.error,
          })
          return unshare(slot)
        }
        slot.failed = failed
        notify(slot, (holder) => holder.failed(failed))
      })

    // Connects once the way a Location's own connection would, declaring roots, and lets go again.
    const acceptsOwn = (slot: Slot) =>
      Effect.suspend(() => {
        const own = McpConnection.make({
          spec: slot.spec,
          endpointLoads,
          authProvider: Effect.suspend(() => slot.holders.values().next().value?.authProvider ?? Effect.undefined),
          // No one asked for this connection, so no one is asked for input on it.
          elicitation: { create: () => Effect.succeed({ action: "cancel" as const }), complete: () => Effect.void },
          environment: host,
          fetch,
          scope,
          lock: Semaphore.makeUnsafe(1).withPermit,
          callbacks: run,
          fork: run,
          events: {
            connecting: Effect.void,
            connected: Effect.void,
            failed: () => Effect.void,
            settled: Effect.void,
            closed: () => Effect.void,
            changed: () => Effect.void,
          },
        })
        // Stopped however the attempt ends: an interrupted one would otherwise leave its process running.
        return own.start.pipe(
          Effect.map(() => own.client !== undefined),
          Effect.ensuring(own.stop),
        )
      })

    // Tells the holders that have seen how their own attempt went.
    const notify = (slot: Slot, tell: (holder: Holder) => void) => {
      for (const holder of slot.holders) if (holder.observing) tell(holder)
    }

    const unshare = (slot: Slot) => {
      slot.unshared = true
      notify(slot, (holder) => holder.unshared())
    }

    const detach = (key: string, slot: Slot) => {
      if (slots.get(key) === slot) slots.delete(key)
    }

    // Closes as soon as the last holder lets go, interrupting a start nobody waits for anymore.
    const release = (key: string, slot: Slot, holder: Holder) =>
      Effect.suspend(() => {
        slot.holders.delete(holder)
        if (slot.holders.size > 0) return Effect.void
        detach(key, slot)
        return Effect.gen(function* () {
          if (slot.start) yield* Fiber.interrupt(slot.start)
          yield* slot.connection.stop.pipe(slot.lock.withPermit)
        })
      })

    const acquire = Effect.fnUntraced(function* (key: string, spec: McpConnection.Spec, holder: Holder) {
      if (unpoolable.has(key)) return "private" as const
      const acquired = yield* Effect.acquireRelease(
        Effect.sync(() => {
          const existing = slots.get(key)
          const slot = existing ?? open(key, spec)
          slot.holders.add(holder)
          return { slot, reused: existing?.connected === true }
        }),
        (acquired) => release(key, acquired.slot, holder),
      )
      const slot = acquired.slot
      // Started once a holder is registered: the attempt reads its OAuth provider from the holders. A start that
      // finds the shared connection failed tries again for every holder.
      if (!slot.connected && !slot.attempt) slot.start = run(begin(key, slot))
      if (slot.attempt) yield* Deferred.await(slot.attempt)
      holder.observing = true
      if (slot.unshared) return "private" as const
      if (slot.connected) return acquired
      const stopped: Failed = {
        failure: { status: "failed", error: "The shared connection stopped" },
      }
      return slot.failed ?? stopped
    })

    const connection = (input: Input): McpConnection.Connection => {
      let mode: Mode = { _tag: "Idle" }
      const live = () => (mode._tag === "Shared" || mode._tag === "Private" ? mode.connection : undefined)
      // The shared connection carries the name of the Location that opened it; forms show this Location's.
      const elicit: McpClient.ElicitationHandler["create"] = (request) =>
        input.elicitation.create({ ...request, server: input.spec.name })

      // Holder callbacks run in the Location's own callback runtime, under its lock, and only while the
      // claim they belong to is the current one.
      const current = (holder: Holder, effect: () => Effect.Effect<void>) =>
        input.callbacks(
          Effect.suspend(() =>
            (mode._tag === "Joining" || mode._tag === "Shared") && mode.holder === holder ? effect() : Effect.void,
          ).pipe(input.lock, Effect.ignore),
        )

      const clear = Effect.suspend(() => {
        if (mode._tag !== "Joining" && mode._tag !== "Shared") return Effect.void
        const claim = mode.claim
        mode = { _tag: "Idle" }
        return Scope.close(claim, Exit.void)
      })

      // Requests through a shared connection bring this Location's elicitation handler along, and any
      // event stream opened on it stops as soon as this Location releases its claim.
      const bind = (client: McpClient.Connection, released: Latch.Latch): McpClient.Connection => ({
        ...client,
        callTool: (request) => client.callTool({ elicitation: elicit, ...request }),
        prompt: (request) => client.prompt({ elicitation: elicit, ...request }),
        readResource: (request) => client.readResource({ elicitation: elicit, ...request }),
        events: client.events
          ? {
              ...client.events,
              stream: (request) => client.events!.stream(request).pipe(Stream.interruptWhen(released.await)),
            }
          : undefined,
      })

      const unwrap = (client: McpClient.Connection) =>
        mode._tag === "Shared" && client === mode.client ? mode.raw : client

      // The Location's own connection, for a key that can't be shared.
      const alone = (selected: Selection) =>
        Effect.suspend(() => {
          const target =
            unpoolable.get(selected.key) === "legacy"
              ? McpTarget.withProtocol(input.spec.target, "legacy")
              : input.spec.target
          const own = McpConnection.make({
            ...input,
            spec: { ...input.spec, target },
            authProvider: selected.authProvider,
            endpointLoads,
          })
          mode = { _tag: "Private", connection: own }
          return own.start
        })

      // Resolves false when the key can't be shared, leaving the start to the Location's own connection.
      const join = (selected: Selection, refresh: boolean) =>
        Effect.gen(function* () {
          yield* input.events.connecting
          const claim = yield* Scope.fork(input.scope)
          const released = Latch.makeUnsafe()
          yield* Scope.addFinalizer(claim, released.open)
          const holder: Holder = {
            authProvider: selected.authProvider,
            elicitation: elicit,
            closed: (failure, snapshot) => current(holder, () => input.events.closed(failure, snapshot)),
            changed: (kind) => current(holder, () => input.events.changed(kind)),
            connected: (connection) =>
              current(holder, () =>
                Effect.suspend(() => {
                  const raw = connection.client
                  // Closed already, which every holder hears on its own.
                  if (!raw) return Effect.void
                  mode = {
                    _tag: "Shared",
                    claim,
                    released,
                    holder,
                    connection,
                    raw,
                    client: bind(raw, released),
                  }
                  return input.events.connected
                }),
              ),
            failed: (failed) =>
              current(holder, () =>
                Effect.suspend(() => {
                  mode = { _tag: "Joining", claim, holder }
                  return input.events.failed(failed.failure, failed.refusal)
                }),
              ),
            unshared: () => current(holder, () => clear.pipe(Effect.andThen(alone(selected)))),
            observing: false,
          }
          mode = { _tag: "Joining", claim, holder }
          const outcome = yield* acquire(selected.key, input.spec, holder).pipe(
            Scope.provide(claim),
            Effect.onInterrupt(() => clear),
          )
          if (outcome === "private") {
            yield* clear
            return false
          }
          // The claim stays: the next start of any holder tries the shared connection again, and each hears how it went.
          if ("failure" in outcome) {
            yield* input.events.failed(outcome.failure, outcome.refusal)
            return true
          }
          if (refresh && outcome.reused) {
            // Re-list before announcing connected so an explicit reconnect picks up server changes (even
            // without list_changed) and notifies every holder without closing their in-flight requests.
            yield* outcome.slot.connection.refresh.pipe(Effect.onInterrupt(() => clear))
          }
          const raw = outcome.slot.connection.client
          // A refusal from any holder can close the slot while we re-list. Its callback waits on this Location's lock.
          if (!raw) {
            yield* clear
            yield* input.events.failed(outcome.slot.failed?.failure ?? { status: "failed", error: "MCP connection closed" })
            return true
          }
          mode = {
            _tag: "Shared",
            claim,
            released,
            holder,
            connection: outcome.slot.connection,
            raw,
            client: bind(raw, released),
          }
          yield* input.events.connected
          return true
        }).pipe(Effect.onExit((exit) => (Exit.isSuccess(exit) && !exit.value ? Effect.void : input.events.settled)))

      const startWith = (refresh: boolean) =>
        Effect.gen(function* () {
          // Fork: a start that finds this Location still holding a failed shared connection lets go of it first.
          yield* clear
          if (
            input.spec.target.type === "local" &&
            input.spec.target.config.cwd === undefined &&
            !unfixed.has(input.spec.name)
          ) {
            unfixed.add(input.spec.name)
            yield* Effect.logWarning(
              "mcp pool ignored: local server has no fixed cwd, so each directory runs its own",
              {
                server: input.spec.name,
              },
            )
          }
          const selected = yield* input.select
          if (!unpoolable.has(selected.key) && (yield* join(selected, refresh))) return
          yield* alone(selected)
        })

      return {
        get client() {
          if (mode._tag === "Shared") return mode.connection.client === mode.raw ? mode.client : undefined
          return live()?.client
        },
        get tools() {
          return live()?.tools
        },
        get prompts() {
          return live()?.prompts
        },
        get skills() {
          return live()?.skills
        },
        start: startWith(false),
        reconnect: startWith(true),
        stop: Effect.gen(function* () {
          if (mode._tag === "Idle") return
          if (mode._tag === "Private") {
            const own = mode.connection
            mode = { _tag: "Idle" }
            return yield* own.stop
          }
          yield* clear
          for (const kind of McpConnection.KINDS) yield* input.events.changed(kind)
        }),
        recovering: (client, request) => {
          if (mode._tag === "Shared") {
            const released = mode.released
            return mode.connection.recovering(unwrap(client), (client) => request(bind(client, released)))
          }
          if (mode._tag === "Private") return mode.connection.recovering(client, request)
          return request(client)
        },
        catalog: (client) => live()?.catalog(unwrap(client)) ?? McpConnection.readCatalog(client),
      }
    }

    return Service.of({ connection, endpointLoads, maintenance })
  }),
)

export const node = makeGlobalNode({
  service: Service,
  layer,
  deps: [EnvironmentHost.node, CrossSpawnSpawner.node, httpFetch, Database.node],
})
