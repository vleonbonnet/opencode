export * as MountedCwd from "./mounted-cwd.js"

import { existsSync } from "node:fs"
import path from "node:path"
import { Volume } from "./volume.js"

type Options = {
  readonly cwd?: string | URL | undefined
  readonly env?: Record<string, string | undefined> | undefined
  readonly shell?: boolean | string | undefined
}

const SCRIPT = 'cd -- "$1" && shift && unset OLDPWD && exec "$@"'

/**
 * The FILE, ARGS and OPTIONS that start a command whose working directory may be on a network volume.
 *
 * macOS starts a process and enters its working directory in one call, which holds the calling thread until the volume
 * answers: a slow one stopped the whole server for 27 s. So a local shell enters the directory and then becomes the
 * command, under the same process ID.
 */
export function wrap<A extends Options>(
  file: string,
  args: readonly string[],
  options: A,
  mounted: (target: string) => boolean = Volume.mounted,
): readonly [file: string, args: string[], options: A] {
  const cwd = options.cwd
  if (process.platform !== "darwin" || typeof cwd !== "string" || !mounted(cwd)) return [file, [...args], options]
  // As Node runs a command line, so that the shell that runs it is the one that enters the directory.
  const command = options.shell
    ? [options.shell === true ? "/bin/sh" : options.shell, "-c", [file, ...args].join(" ")]
    : [file, ...args]
  const rest = { ...options, cwd: undefined, shell: false }
  // A program that does not exist fails to start, rather than as an exit code of the shell.
  if (!onPath(command[0], options.env?.PATH ?? process.env.PATH)) return [command[0], command.slice(1), rest]
  return ["/bin/dash", ["-c", SCRIPT, "sh", cwd, ...command], rest]
}

function onPath(file: string, search = "") {
  return file.includes("/") || search.split(path.delimiter).some((directory) => existsSync(path.join(directory, file)))
}
