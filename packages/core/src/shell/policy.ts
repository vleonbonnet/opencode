export * as ShellPolicy from "./policy.js"

import os from "os"
import { Effect, Result } from "effect"
import type { Permission } from "@opencode/schema/permission"
import { PermissionMatch } from "../permission/match.js"
import { Wildcard } from "../util/wildcard.js"
import { ShellKube } from "./kube.js"
import { ShellParse } from "./parse.js"

export { decidingResource } from "../permission/match.js"

// A shell command decided as the shell tool decides it, for the hooks of agents that cannot run OpenCode (Claude Code,
// Codex), which bundle this module on its own. Each command the scan finds is decided by the rule deciding its
// spellings; a denied command denies the call, and one that asks, or that no rule decides, asks for it. A command the
// scan cannot read is decided as the shell tool decides it: denied when any shell rule denies, since that rule cannot
// be matched against the commands within it, and otherwise decided as one resource, the whole command. The call's
// Kubernetes writes are then decided by the `kube.write` rules on the API servers they reach (see ShellKube), unless
// the shell rules already deny or ask: a server no rule decides is allowed, as OpenCode's default rules allow it.
export type Decision = {
  effect: Permission.Effect
  // The command, or for a Kubernetes write the API server, that decides the call, the rule deciding it and the
  // spelling the rule matched; no rule when none matches, and nothing for an allowed call or one the scan refuses.
  resource?: string
  rule?: Permission.Rule
  spelling?: string
  // What the agent is told when the call is denied, and the user when a Kubernetes write asks.
  reason?: string
  // The Kubernetes write that decides the call, when one does.
  kube?: { command: string; server: string }
}

export type Input = {
  command: string
  // The shell running the command, which picks its dialect.
  shell: string
  cwd: string
  rules: Permission.Ruleset
  // The environment the command starts with, and the home `~` names, which pick the cluster a Kubernetes write
  // reaches; this process's own when not given.
  env?: Readonly<Record<string, string | undefined>>
  home?: string
}

const action = "shell"

export async function decide(input: Input): Promise<Decision> {
  const scanned = await Effect.runPromise(Effect.result(ShellParse.scan(input.command, input.shell, input.cwd)))
  const decided = Result.isFailure(scanned) ? unreadable(input, scanned.failure) : commands(input, scanned.success)
  if (decided.effect !== "allow") return decided
  return kube(input, Result.isSuccess(scanned) ? scanned.success : undefined)
}

function commands(input: Input, scanned: ShellParse.Result): Decision {
  const decided = scanned.commands.map((command) => ({
    resource: command.resource,
    ...PermissionMatch.decidingResource(action, [command.resource, ...(command.alternates ?? [])], input.rules),
  }))
  const denied = decided.find((item) => item.rule?.effect === "deny")
  if (denied?.rule)
    return {
      effect: "deny",
      resource: denied.resource,
      rule: denied.rule,
      spelling: denied.spelling,
      reason: PermissionMatch.reason(action, denied.rule) ?? `Permission denied: ${action}`,
    }
  const asked = decided.find((item) => item.rule?.effect !== "allow")
  if (asked)
    return {
      effect: "ask",
      resource: asked.resource,
      ...(asked.rule ? { rule: asked.rule, spelling: asked.spelling } : {}),
    }
  return { effect: "allow" }
}

function unreadable(input: Input, failure: ShellParse.OpaqueError): Decision {
  if (input.rules.some((rule) => rule.effect === "deny" && Wildcard.match(action, rule.action)))
    return {
      effect: "deny",
      reason: `${failure.message}. A shell deny rule is configured and the command cannot be checked against it; rewrite it without eval or other dynamic execution.`,
    }
  const decided = PermissionMatch.decidingResource(action, [input.command], input.rules)
  if (decided?.rule.effect === "allow") return { effect: "allow" }
  return {
    effect: "ask",
    resource: input.command,
    ...(decided ? { rule: decided.rule, spelling: decided.spelling } : {}),
  }
}

// The decision on the Kubernetes writes of the call, SCANNED or, when the scan cannot read it, the whole command:
// denied when a rule denies a server one reaches, else asked when a rule asks before one.
async function kube(input: Input, scanned: ShellParse.Result | undefined): Promise<Decision> {
  // Without a rule for Kubernetes writes, none is decided, and no kubeconfig need be read.
  if (!input.rules.some((rule) => Wildcard.match(ShellKube.action, rule.action))) return { effect: "allow" }
  const writes = await ShellKube.writes(
    scanned ? scanned.commands.map((command) => command.resource) : [input.command],
    {
      shell: input.shell,
      cwd: input.cwd,
      home: input.home ?? os.homedir(),
      env: input.env ?? process.env,
      moves: (scanned?.directories.length ?? 0) > 0,
    },
  )
  const decided = writes.flatMap((write) =>
    write.servers.flatMap((server) => {
      const found = PermissionMatch.decidingResource(ShellKube.action, [server], input.rules)
      return found ? [{ command: write.command, server, rule: found.rule }] : []
    }),
  )
  const denied = decided.find((item) => item.rule.effect === "deny")
  if (denied)
    return {
      effect: "deny",
      resource: denied.server,
      rule: denied.rule,
      spelling: denied.server,
      reason: PermissionMatch.reason(ShellKube.action, denied.rule) ?? `Permission denied: ${ShellKube.action}`,
      kube: { command: denied.command, server: denied.server },
    }
  const asked = decided.find((item) => item.rule.effect === "ask")
  if (asked)
    return {
      effect: "ask",
      resource: asked.server,
      rule: asked.rule,
      spelling: asked.server,
      reason: `OpenCode rule "${ShellKube.action} ${asked.rule.resource}" asks before \`${asked.command}\` changes ${
        asked.server === ShellKube.UNKNOWN ? "a cluster it cannot tell" : asked.server
      }`,
      kube: { command: asked.command, server: asked.server },
    }
  return { effect: "allow" }
}
