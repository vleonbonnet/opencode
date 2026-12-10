export * as ShellAgentEnvironment from "./agent-environment.js"

import { Effect } from "effect"
import { Agent } from "../agent.js"
import { Permission } from "../permission.js"
import { PermissionDelegation } from "../permission/delegation.js"
import { Session } from "../session.js"
import type { SessionSchema } from "../session/schema.js"

/**
 * The variables the shell commands of SESSION's AGENT run with, its agent by default: the agent's `environment`, then
 * plan's when plan delegated the Session or one of its ancestors. Plan's rules bind the subagents it launches (see
 * PermissionDelegation), and its environment goes with them, so that a subagent plan launches runs as plan does: with
 * plan's read-only Kubernetes identity, for example. A later agent's value replaces an earlier one's.
 */
export const variables = Effect.fnUntraced(function* (session: SessionSchema.Info, agent?: Agent.ID) {
  const agents = yield* Agent.Service
  const permission = yield* Permission.Service
  const own = yield* agents.resolve(agent ?? session.agent)
  const ceilings = yield* permission.ceilings(session)
  const delegated = ceilings.some((ceiling) => ceiling.delegator.agent === PermissionDelegation.plan)
  const plan = delegated ? yield* agents.get(PermissionDelegation.plan) : undefined
  return { ...own?.environment, ...plan?.environment } as Record<string, string>
})

/** `variables` for a Session named by its ID, with the services it reads bound now. */
export const make = Effect.gen(function* () {
  const sessions = yield* Session.Service
  const agents = yield* Agent.Service
  const context = yield* Effect.context<Agent.Service | Permission.Service>()
  return Effect.fnUntraced(function* (input: { readonly sessionID: SessionSchema.ID; readonly agent: Agent.ID }) {
    // Without an environment on the agent or on plan there is nothing to set, and no Session to read.
    const own = yield* agents.resolve(input.agent)
    const plan = yield* agents.get(PermissionDelegation.plan)
    if (!own?.environment && !plan?.environment) return {} as Record<string, string>
    const session = yield* sessions.get(input.sessionID)
    return yield* variables(session, input.agent).pipe(Effect.provide(context))
  })
})

/** Sets VARIABLES in ENV, the environment of a shell command about to start. */
export const apply = (env: Record<string, string | undefined>, variables: Record<string, string>) =>
  void Object.assign(env, variables)
