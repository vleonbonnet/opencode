export * as VanishedWatch from "./vanished-watch.js"

import type { FSWatcher } from "node:fs"
import { existsSync } from "node:fs"
import path from "path"

/**
 * Closes an `fs.watch` watcher once its directory is gone and ends its subscribers.
 *
 * On Windows, Bun re-arms the watch of a deleted directory forever: every pass emits
 * a `rename` naming the directory itself and never an error, so the watch spins a
 * core in the kernel until `close()`. Only events about the directory itself (its
 * full path, or its base name as inotify reports it) pay for the existence check.
 */
export function attach(watcher: FSWatcher, directory: string, end?: () => void) {
  watcher.on("change", (event, file) => {
    if (event !== "rename" || typeof file !== "string") return
    if (!path.isAbsolute(file) && file !== path.basename(directory)) return
    if (existsSync(directory)) return
    watcher.close()
    end?.()
  })
}
