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
    if (!path.isAbsolute(file) && (file !== path.basename(directory) || existsSync(directory))) return
    close()
  })
  if (process.platform === "darwin") watcher.on("close", poll(directory, close))
}

/** How often macOS checks that the watched directories still exist. */
export const POLL_MS = 2_000

const polled = new Map<string, Set<() => void>>()
const timer: { current?: ReturnType<typeof setInterval> } = {}

/** Close every watch of DIRECTORY once it is gone; return what stops checking it for CLOSE. */
function poll(directory: string, close: () => void) {
  const closes = polled.get(directory) ?? new Set()
  closes.add(close)
  polled.set(directory, closes)
  timer.current ??= setInterval(sweep, POLL_MS)
  timer.current.unref?.()
  return () => {
    closes.delete(close)
    if (closes.size === 0 && polled.get(directory) === closes) polled.delete(directory)
    stopWhenIdle()
  }
}

function sweep() {
  Array.from(polled)
    .filter(([directory]) => !existsSync(directory))
    .forEach(([directory, closes]) => {
      polled.delete(directory)
      Array.from(closes).forEach((close) => close())
    })
  stopWhenIdle()
}

function stopWhenIdle() {
  if (polled.size > 0 || timer.current === undefined) return
  clearInterval(timer.current)
  timer.current = undefined
}

/** The directories macOS is checking, for tests. */
export const pollingDirectories = () => Array.from(polled.keys())
