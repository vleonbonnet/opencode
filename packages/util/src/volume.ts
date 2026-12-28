export * as Volume from "./volume.js"

import { readlinkSync } from "node:fs"
import { realpath, stat } from "node:fs/promises"
import { homedir } from "node:os"
import path from "path"
import { Effect, Option } from "effect"

/** How long a volume may take to answer before what asked goes on without it. */
export const ANSWER_TIMEOUT = "10 seconds"

const MOUNTED = /^\/(?:Volumes|mnt)\/[^/]+$/

/**
 * The volume that holds TARGET, following links such as one from the home directory to a network volume.
 *
 * It reads links from the root down and stops at the volume, so it never asks the volume anything: a network one can
 * take seconds to answer.
 */
export function of(target: string, links = 40): string {
  const full = path.resolve(target)
  const root = path.parse(full).root
  if (root !== path.parse(homedir()).root) return root.toLowerCase()
  const names = full.slice(root.length).split(path.sep)
  for (const index of names.keys()) {
    const current = path.join(root, ...names.slice(0, index + 1))
    if (process.platform !== "win32" && MOUNTED.test(current)) return current
    const link = links > 0 ? linkTarget(current) : undefined
    if (link !== undefined) return of(path.resolve(path.dirname(current), link, ...names.slice(index + 1)), links - 1)
  }
  return root.toLowerCase()
}

function linkTarget(file: string) {
  try {
    return readlinkSync(file)
  } catch {
    return undefined
  }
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
