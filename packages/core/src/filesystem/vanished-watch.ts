export * as VanishedWatch from "./vanished-watch.js"

import type { FSWatcher } from "node:fs"
import { access } from "node:fs/promises"
import path from "path"
import { isRecord } from "@opencode/util/record"
import { volumePoller } from "./volume-poller.js"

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
  if (process.platform === "darwin")
    watcher.on(
      "close",
      poller.add(directory, (gone) => gone && close()),
    )
}

/** How often macOS checks that the watched directories still exist. */
export const POLL_MS = 2_000

// Any other error, such as a network volume timing out, says nothing about the directory.
function vanished(directory: string) {
  return access(directory).then(
    () => false,
    (error: unknown) => isRecord(error) && (error.code === "ENOENT" || error.code === "ENOTDIR"),
  )
}

const poller = volumePoller(vanished, POLL_MS)

/** The directories macOS is checking, for tests. */
export const pollingDirectories = poller.targets
