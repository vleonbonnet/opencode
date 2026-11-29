export * as VanishedWatch from "./vanished-watch.js"

import type { FSWatcher } from "node:fs"
import { existsSync } from "node:fs"
import path from "path"

/**
 * Closes an `fs.watch` watcher once its directory is gone and ends its subscribers.
 *
 * On Windows, Bun re-arms the watch of a deleted directory forever: every pass emits
 * a `rename` naming the directory itself and never an error, so the watch spins a
 * core in the kernel until `close()`. libuv reports the full path only for a deleted
 * directory, so that closes the watch even when a new directory already took the
 * name. inotify reports the base name, which a child can share, so that case
 * checks that the directory is gone.
 */
export function attach(watcher: FSWatcher, directory: string, end?: () => void) {
  watcher.on("change", (event, file) => {
    if (event !== "rename" || typeof file !== "string") return
    if (!path.isAbsolute(file) && (file !== path.basename(directory) || existsSync(directory))) return
    watcher.close()
    end?.()
  })
}
