export * as MountedWatch from "./mounted-watch.js"

import { stat } from "node:fs/promises"
import { Effect, Option } from "effect"
import { Volume } from "@opencode/util/volume"
import { volumePoller } from "./volume-poller.js"
import type { Update } from "./watcher.js"

/** How often the files on mounted volumes are read. */
const POLL_MS = 5_000

/**
 * Watches files by reading their metadata on a timer, for macOS volumes that may be network ones.
 *
 * Bun's `fs.watch` there asks every watched volume again on each new watch, under a lock the main thread waits for. A
 * slow volume then stops the whole server for as long as it takes to answer, even when the new watch is a local one.
 * Reading the files also finds what other machines change, which macOS does not report.
 */
export function make(ask: (file: string) => Promise<string | undefined> = signature, interval = POLL_MS) {
  const poller = volumePoller(ask, interval)
  return {
    subscribe: (files: readonly string[], publish: (update: Update) => void) =>
      Effect.promise(() => Promise.all(files.map(ask))).pipe(
        // Without a first answer, the next one counts as a change: what the subscriber read may be older.
        Effect.timeoutOption(Volume.ANSWER_TIMEOUT),
        Effect.map((first) => {
          const stops = files.map((file, index) => {
            let known = Option.getOrUndefined(first)?.[index]
            return poller.add(file, (current) => {
              if (current === undefined || current === known) return
              known = current
              publish({ path: file, type: "update" })
            })
          })
          return { unsubscribe: () => Promise.resolve(stops.forEach((stop) => stop())), backend: "poll" }
        }),
      ),
  }
}

/** What changes when FILE does; undefined when its volume gave no answer. */
export function signature(file: string): Promise<string | undefined> {
  return stat(file, { bigint: true }).then(
    (info) => [info.size, info.mtimeNs, info.ctimeNs, info.birthtimeNs, info.ino].join(":"),
    (error: NodeJS.ErrnoException) => (error.code === "ENOENT" || error.code === "ENOTDIR" ? "missing" : undefined),
  )
}

export const subscribe = make().subscribe
