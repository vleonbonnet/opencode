export * as PermissionMatch from "./match.js"

import type { Permission } from "@opencode/schema/permission"
import type { PermissionPolicy } from "./policy.js"
import { Wildcard } from "../util/wildcard.js"

// How rules decide a request, without the services that collect them, so agents other than OpenCode can bundle it.

// Path matching is upstream's, in policy.ts; the shell policy bundle builds it from there.
export { type EvaluateOptions, ignoresCase, pathActions } from "./policy.js"
import { candidates, type EvaluateOptions, matchesAction } from "./policy.js"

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
  return decidingAny(action, [resource], rules, options)?.rule
}

// The spellings of the resource at INDEX of a request: the resource, then its alternates.
export function spellings(input: Pick<Permission.Request, "resources" | "alternates">, index: number) {
  return [named(input)[index], ...(input.alternates?.[index] ?? [])]
}

// A request naming no resources is judged by the action's wildcard rules, as in policy.ts.
const named = (input: Pick<Permission.Request, "resources">) => (input.resources.length ? input.resources : ["*"])

// The rule that decides ACTION on a resource written as SPELLINGS: the latest rule in the merged order that matches
// any of them, with the spelling it matched; none when no rule matches any, and asking is the default. A spelling's
// aliases, such as the absolute path of a relative file, name the same resource: a rule matching one matches it.
export function decidingAny(
  action: string,
  spellings: readonly string[],
  rules: Permission.Ruleset,
  options?: EvaluateOptions,
) {
  const names = spellings.flatMap((spelling) => candidates(action, spelling, options))
  for (let index = rules.length - 1; index >= 0; index--) {
    const rule = rules[index]
    if (!matchesAction(rule, action)) continue
    const name = names.find((item) => Wildcard.match(item.value, rule.resource, item.ignoreCase))
    if (name !== undefined) return { rule, spelling: name.value }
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
  for (const [index, resource] of named(input).entries()) {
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
  return named(input).flatMap((resource, index): Permission.Reason[] => {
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
  for (const index of named(input).keys()) {
    const decided = matchResource(policy, input.action, spellings(input, index), options)
    if (decided?.rule.effect === "deny") return { effect: "deny", denial: decided.rule } as const
    if (!decided || decided.rule.effect === "ask") effect = "ask"
  }
  return { effect }
}
