export * as Volume from "./volume.js"

import { realpath, stat } from "node:fs/promises"
import { homedir } from "node:os"
import path from "path"
import { Effect, Option } from "effect"

/** How long a volume may take to answer before what asked goes on without it. */
export const ANSWER_TIMEOUT = "10 seconds"

/** The volume that holds TARGET, read from the path alone: asking a network volume can take seconds. */
export function of(target: string) {
  if (process.platform === "win32") return path.parse(target).root.toLowerCase()
  return /^\/(?:Volumes|mnt)\/[^/]+/.exec(target)?.[0] ?? "/"
}

/** Whether TARGET is on another volume than the home directory, which may be a network one. */
export const mounted = (target: string) => of(target) !== of(homedir())

/** `Watcher.directoryIdentity` of a directory on a mounted volume, read off the main thread. */
export const identity = (target: string): Effect.Effect<string | undefined> =>
  Effect.promise(() =>
    Promise.all([stat(target, { bigint: true }), realpath(target)]).then(
      ([info, real]) => [info.dev, info.ino, info.birthtimeNs, real].join(":"),
      () => undefined,
    ),
  ).pipe(Effect.timeoutOption(ANSWER_TIMEOUT), Effect.map(Option.getOrUndefined))
