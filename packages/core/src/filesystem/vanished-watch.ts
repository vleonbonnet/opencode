export * as VanishedWatch from "./vanished-watch.js"

import type { FSWatcher } from "node:fs"
import { access } from "node:fs/promises"
import path from "path"
import { isRecord } from "@opencode/util/record"
import { Volume } from "./volume.js"

/**
 * Closes an `fs.watch` watcher once its directory is gone and ends its subscribers.
 *
 * On Windows, Bun re-arms the watch of a deleted directory forever: every pass emits
 * a `rename` naming the directory itself and never an error, so the watch spins a
 * core in the kernel until `close()`. libuv reports the full path only for a deleted
 * directory, so that closes the watch even when a new directory already took the
 * name. inotify reports the base name, which a child can share, so that case
 * checks that the directory is gone.
 *
 * On macOS, Bun reports nothing at all when a watched directory is deleted, not even
 * the deletion of the files in it, so the watch would stay open until the process
 * ends. There one shared timer checks that each watched directory still exists.
 */
export function attach(watcher: FSWatcher, directory: string, end?: () => void) {
  const state = { closed: false }
  const close = () => {
    if (state.closed) return
    state.closed = true
    watcher.close()
    end?.()
  }
  watcher.on("change", (event, file) => {
    if (event !== "rename" || typeof file !== "string") return
    if (path.isAbsolute(file)) return close()
    if (file === path.basename(directory)) void vanished(directory).then((gone) => gone && close())
  })
  if (process.platform === "darwin") watcher.on("close", shared.add(directory, close))
}

/** How often macOS checks that the watched directories still exist. */
export const POLL_MS = 2_000

/**
 * One timer that asks `vanished` about each added directory and closes the watches of those that are gone.
 *
 * Each volume is asked about one directory at a time, apart from the other volumes. A network volume that is slow to
 * answer then holds one thread of the pool, and delays neither the main thread nor the checks of local directories.
 */
export function poller(vanished: (directory: string) => Promise<boolean>) {
  const polled = new Map<string, Set<() => void>>()
  const checking = new Set<string>()
  const timer: { current?: ReturnType<typeof setInterval> } = {}

  const remove = (directory: string, close: () => void) => {
    const closes = polled.get(directory)
    closes?.delete(close)
    if (closes?.size === 0) polled.delete(directory)
    if (polled.size > 0 || timer.current === undefined) return
    clearInterval(timer.current)
    timer.current = undefined
  }

  const check = async (name: string, directories: readonly string[]) => {
    checking.add(name)
    for (const directory of directories) {
      // Watches added while the volume answers belong to a directory that may have been created again since.
      const closes = Array.from(polled.get(directory) ?? [])
      if (closes.length === 0 || !(await vanished(directory))) continue
      closes
        .filter((close) => polled.get(directory)?.has(close))
        .forEach((close) => {
          remove(directory, close)
          close()
        })
    }
    checking.delete(name)
  }

  const sweep = () =>
    Map.groupBy(polled.keys(), Volume.of).forEach((directories, name) => {
      if (!checking.has(name)) void check(name, directories)
    })

  return {
    /** Close with CLOSE once DIRECTORY is gone; return what stops checking it. */
    add(directory: string, close: () => void) {
      polled.set(directory, (polled.get(directory) ?? new Set()).add(close))
      timer.current ??= setInterval(sweep, POLL_MS)
      timer.current.unref?.()
      return () => remove(directory, close)
    },
    sweep,
    directories: () => Array.from(polled.keys()),
  }
}

// Any other error, such as a network volume timing out, says nothing about the directory.
function vanished(directory: string) {
  return access(directory).then(
    () => false,
    (error: unknown) => isRecord(error) && (error.code === "ENOENT" || error.code === "ENOTDIR"),
  )
}

const shared = poller(vanished)

/** The directories macOS is checking, for tests. */
export const pollingDirectories = shared.directories
