export * as ShellPermissions from "./permissions.js"

import { Global } from "@opencode/util/global"
import { Effect, Result, Schema } from "effect"
import { FileAccess } from "../file-access.js"
import { PermissionPolicy } from "../permission/policy.js"
import { ShellParse } from "./parse.js"

import { ShellKubeRequest } from "./kube-request.js"

export class UnverifiableError extends Schema.TaggedError<UnverifiableError>()("ShellPermissions.UnverifiableError", {
  reason: Schema.String,
}) {
  override get message() {
    return `Portable shell scanner cannot analyze command: ${this.reason}. A shell deny rule is configured and the command cannot be checked against it; rewrite it without eval or other dynamic execution.`
  }
}

export const requests = Effect.fnUntraced(function* <E>(
  access: FileAccess.Interface,
  input: {
    readonly command: string
    readonly program: string
    readonly target: FileAccess.Target
    readonly once?: boolean
    /** Shown with the shell request, for clients to render the approval: the command, its directory, shell and timeout. */
    readonly metadata?: Record<string, unknown>
    /** The agent's and session's policy, read only for a command the scanner can't analyze. */
    readonly policy: Effect.Effect<PermissionPolicy.Policy, E>
    /** The environment the command starts with, which picks the Kubernetes cluster a write reaches. */
    readonly env?: Readonly<Record<string, string | undefined>>
  },
) {
  const scanned = yield* Effect.result(
    ShellParse.scan(input.command, input.program, input.target.absolute, {
      // The server's home is where a local `~` points, which a bare `os.homedir()` can miss.
      home: input.target.environment.local ? Global.Path.home : null,
      path: input.target.environment.path,
    }),
  )
  const kube = yield* ShellKubeRequest.of(input, Result.isSuccess(scanned) ? scanned.success : undefined)
  if (Result.isFailure(scanned)) {
    // A deny pattern can't be matched against subcommands the scanner couldn't find.
    if (PermissionPolicy.hasDeny(yield* input.policy, "shell"))
      return yield* new UnverifiableError({ reason: scanned.failure.reason })
    // An unanalyzed command may reach any directory, so only rules allowing every directory settle it, and approval
    // is never saved as a pattern.
    return [
      { action: "external_directory", resources: ["*"], save: undefined },
      {
        action: "shell",
        resources: [input.command],
        save: undefined,
        metadata: { ...input.metadata, reason: scanned.failure.reason },
      },
      ...kube,
    ]
  }
  const parsed = scanned.success
  // Directory arguments are relative to the command's working directory on the same machine.
  const directories = yield* Effect.forEach(parsed.directories, (directory) =>
    access.resolve({ path: directory, base: input.target, kind: "directory" }),
  )
  const external = FileAccess.externalDirectoryRequest([input.target, ...directories])
  const command =
    parsed.commands.length > 0 || input.once
      ? {
          action: "shell",
          resources: parsed.commands.length > 0 ? parsed.commands.map((command) => command.resource) : [input.command],
          ...(parsed.commands.some((command) => command.alternates)
            ? { alternates: parsed.commands.map((command) => command.alternates ?? []) }
            : {}),
          save: parsed.commands.flatMap((command) => (command.save === undefined ? [] : [command.save])),
          ...(input.metadata ? { metadata: input.metadata } : {}),
        }
      : undefined
  return [external, command, ...kube].flatMap((request) =>
    request ? [{ ...request, save: input.once ? undefined : request.save }] : [],
  )
})
