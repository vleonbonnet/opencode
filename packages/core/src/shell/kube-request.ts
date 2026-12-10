export * as ShellKubeRequest from "./kube-request.js"

import { Global } from "@opencode/util/global"
import { Effect } from "effect"
import type { FileAccess } from "../file-access.js"
import { ShellKube } from "./kube.js"
import type { ShellParse } from "./parse.js"

/**
 * The `kube.write` request of a shell command, as a list of none or one: the API servers its Kubernetes writes may
 * reach (see ShellKube). PARSED is the scan of the command, or none when the scan could not read it. ENV is the
 * environment the command starts with, the server's own when the caller gives none.
 */
export const of = (
  input: {
    readonly command: string
    readonly program: string
    readonly target: FileAccess.Target
    readonly metadata?: Record<string, unknown>
    readonly env?: Readonly<Record<string, string | undefined>>
  },
  parsed: ShellParse.Result | undefined,
) =>
  Effect.promise(() =>
    ShellKube.request(
      parsed ? parsed.commands.map((command) => command.resource) : [input.command],
      {
        shell: input.program,
        cwd: input.target.absolute,
        // Another machine's kubeconfig cannot be read from here.
        home: input.target.environment.local ? Global.Path.home : undefined,
        env: input.env ?? process.env,
        moves: (parsed?.directories.length ?? 0) > 0,
      },
      input.metadata,
    ),
  ).pipe(Effect.map((request) => (request ? [request] : [])))
