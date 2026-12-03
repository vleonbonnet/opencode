export * as PermissionMatch from "./match.js"

import type { Permission } from "@opencode/schema/permission"
import type { PermissionPolicy } from "./policy.js"
import { Wildcard } from "../util/wildcard.js"

// How rules decide a request, without the services that collect them, so agents other than OpenCode can bundle it.

/** Actions whose resources are file paths. */
export const pathActions = ["external_directory", "read", "edit"] as const

export interface EvaluateOptions {
  /** Whether unprefixed and `local:` file paths in the current Location ignore case by default. */
  readonly caseInsensitive?: boolean
  /** Whether file paths on a paired machine ignore case by default, when known from its worker's hello. */
  readonly machineCaseInsensitive?: (machine: string) => boolean | undefined
}

/** macOS and Windows volumes ignore case by default, so `.OPENCODE/x` opens `.opencode/x`; rules for file paths must match it too. */
export function ignoresCase(action: string, resource?: string, options?: EvaluateOptions) {
  if (!pathActions.some((item) => item === action)) return process.platform === "win32"
  if (resource !== undefined) {
    // Windows paths ignore case on any host: local server paths (`C:/…`, `//server/…`, `\\server\…`),
    // machine/local-prefixed paths (`win:C:/…`, `win:\\server\…`, `win://server/…`, `local:C:/…`), and `wrk_…:C:/…`.
    if (WINDOWS_REST.test(resource)) return true
    const colon = resource.indexOf(":")
    if (colon > 1) {
      const prefix = resource.slice(0, colon)
      const rest = resource.slice(colon + 1)
      if ((prefix === "local" || isMachineName(prefix) || isWorkspaceID(prefix)) && WINDOWS_REST.test(rest)) return true
      // POSIX workspace sandboxes (`wrk_…:/…`, after `WINDOWS_REST` handled `wrk_…:C:/…`) are case-sensitive on every host.
      if (isWorkspaceID(prefix)) return false
      if (isMachineName(prefix) && MACHINE_REST.test(rest))
        return (
          options?.machineCaseInsensitive?.(prefix) ??
          options?.caseInsensitive ??
          (process.platform === "darwin" || process.platform === "win32")
        )
    }
  }
  if (options?.caseInsensitive !== undefined) return options.caseInsensitive
  return process.platform === "darwin" || process.platform === "win32"
}

// The patterns of `Machine.Name` and `Workspace.ID`, without their schemas, so the shell policy bundle stays small.
export const isMachineName = (name: string) => name !== "local" && /^[a-z][a-z0-9-]{1,62}$/.test(name)
export const isWorkspaceID = (id: string) => /^wrk_[A-Za-z0-9_-]+$/u.test(id)
const WINDOWS_REST = /^(?:[A-Za-z]:[\\/]|\/\/|\\\\)/
const MACHINE_REST = /^(?:\/(?!\/)|~|[A-Za-z]:[\\/]|\\|\*$)/

export function evaluate(action: string, resource: string, ...rulesets: Permission.Ruleset[]): Permission.Rule {
  return (
    deciding(action, resource, rulesets.flat()) ?? {
      action,
      resource: "*",
      effect: "ask",
    }
  )
}

// The rule that decides ACTION on RESOURCE, the last one matching; none when no rule matches, and asking is the
// default.
export function deciding(action: string, resource: string, rules: Permission.Ruleset, options?: EvaluateOptions) {
  const ignoreCase = ignoresCase(action, resource, options)
  return rules.findLast(
    (rule) => Wildcard.match(action, rule.action) && Wildcard.match(resource, rule.resource, ignoreCase),
  )
}

// The spellings of the resource at INDEX of a request: the resource, then its alternates.
export function spellings(input: Pick<Permission.Request, "resources" | "alternates">, index: number) {
  return [input.resources[index], ...(input.alternates?.[index] ?? [])]
}

// The rule that decides ACTION on a resource written as SPELLINGS: the latest rule in the merged order that matches
// any of them, with the spelling it matched; none when no rule matches any, and asking is the default.
export function decidingAny(
  action: string,
  spellings: readonly string[],
  rules: Permission.Ruleset,
  options?: EvaluateOptions,
) {
  for (let index = rules.length - 1; index >= 0; index--) {
    const rule = rules[index]
    if (!Wildcard.match(action, rule.action)) continue
    const spelling = spellings.find((item) => Wildcard.match(item, rule.resource, ignoresCase(action, item, options)))
    if (spelling !== undefined) return { rule, spelling }
  }
}

// The rule that decides ACTION on a resource written as SPELLINGS, with the spelling it matched: a spelling the rule
// deciding it alone denies, else the latest rule matching any of them; none when no rule matches any.
export function decidingResource(
  action: string,
  spellings: readonly string[],
  rules: Permission.Ruleset,
  options?: EvaluateOptions,
) {
  for (const spelling of spellings) {
    const rule = deciding(action, spelling, rules, options)
    if (rule?.effect === "deny") return { rule, spelling }
  }
  return decidingAny(action, spellings, rules, options)
}

// The first resource of a request RULES deny, with the rule and the spelling it denies.
export function denial(
  input: Pick<Permission.Request, "action" | "resources" | "alternates">,
  rules: Permission.Ruleset,
  options?: EvaluateOptions,
) {
  for (const [index, resource] of input.resources.entries()) {
    const decided = decidingResource(input.action, spellings(input, index), rules, options)
    if (decided?.rule.effect === "deny") return { resource, ...decided }
  }
}

// Why RULE denies ACTION, as the agent is told: its message after the permission, none when it has no message.
export function reason(action: string, rule: Permission.Rule) {
  return rule.message === undefined ? undefined : `Permission denied: ${action}. ${rule.message}`
}

type Match = { rule: Permission.Rule; spelling: string }
type Input = Pick<Permission.Request, "action" | "resources" | "alternates">

export function policyMatch(
  policy: PermissionPolicy.Policy,
  action: string,
  names: readonly string[],
  options?: EvaluateOptions,
): Match | undefined {
  switch (policy._tag) {
    case "rules":
      return decidingAny(action, names, policy.rules, options)
    case "override":
      return decidingAny(action, names, policy.next, options) ?? policyMatch(policy.base, action, names, options)
    case "fallback": {
      const primary = policyMatch(policy.base, action, names, options)
      if (primary && primary.rule.effect !== "ask") return primary
      return policyMatch(policy.secondary, action, names, options) ?? primary
    }
  }
}

function matchResource(
  policy: PermissionPolicy.Policy,
  action: string,
  names: readonly string[],
  options?: EvaluateOptions,
) {
  if (policy._tag === "rules") return decidingResource(action, names, policy.rules, options)
  for (const name of names) {
    const decision = policyMatch(policy, action, [name], options)
    if (decision?.rule.effect === "deny") return decision
  }
  return policyMatch(policy, action, names, options)
}

export function reasons(input: Input, policies: ReadonlyArray<PermissionPolicy.Policy>, options?: EvaluateOptions) {
  return input.resources.flatMap((resource, index): Permission.Reason[] => {
    const names = spellings(input, index)
    for (const policy of policies) {
      const decided = matchResource(policy, input.action, names, options)
      if (!decided) return [{ resource }]
      if (decided.rule.effect === "ask")
        return [
          { resource, ...(decided.spelling === resource ? {} : { spelling: decided.spelling }), rule: decided.rule },
        ]
    }
    return []
  })
}

export function assess(input: Input, policy: PermissionPolicy.Policy, options?: EvaluateOptions) {
  let effect: Permission.Effect = "allow"
  for (const index of input.resources.keys()) {
    const decided = matchResource(policy, input.action, spellings(input, index), options)
    if (decided?.rule.effect === "deny") return { effect: "deny", denial: decided.rule } as const
    if (!decided || decided.rule.effect === "ask") effect = "ask"
  }
  return { effect }
}
