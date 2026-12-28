export * as StatFilter from "./stat-filter.js"

import { stat } from "node:fs/promises"
import path from "path"
import { Effect, Option } from "effect"
import type { NativeInterface } from "./watcher.js"
import { Volume } from "./volume.js"

type Update = { readonly path: string; readonly type: "create" | "update" | "delete" }

/**
 * NATIVE, whose file watches report only updates that changed the file's metadata.
 *
 * The files are read off the main thread, before the watch starts. A network volume can take seconds to answer, and
 * `fs.watch` opens the directory on the main thread, so a volume that does not answer at all is not watched.
 */
export const filtered = (native: NativeInterface): NativeInterface => ({
  subscribe: (input) => {
    if (input.type === "directory") return native.subscribe(input)
    const files = input.type === "entries" ? input.names.map((name) => path.join(input.target, name)) : [input.target]
    return Effect.promise(() => publishChanged(input.publish, files)).pipe(
      Effect.timeoutOption(Volume.ANSWER_TIMEOUT),
      Effect.flatMap((publish) =>
        Option.isSome(publish)
          ? native.subscribe({ ...input, publish: publish.value })
          : Effect.logError("failed to watch directory", { path: input.target, error: "volume does not answer" }).pipe(
              Effect.as(undefined),
            ),
      ),
    )
  },
})

/**
 * Drops `fs.watch` updates of a file whose metadata did not change.
 *
 * On Windows, NTFS updates a file's last-access time at most once an hour, and Bun's `fs.watch` reports that as a
 * `change`. Any reader then reloaded what watched the file: an agent hook importing a plugin's modules reloaded every
 * Location's plugins once an hour. A read leaves size, modification time and change time as they were; a write, a
 * `chmod` or a replacement moves one of them, or the file's identity.
 */
export async function publishChanged<A extends Update>(publish: (update: A) => void, files: readonly string[]) {
  const known = new Map(
    await Promise.all(files.map(async (file) => [path.resolve(file), await signature(file)] as const)),
  )
  // Updates are handled in turn, so each one is compared with the state the one before it reported.
  let queue = Promise.resolve()
  return (update: A) => {
    const file = path.resolve(update.path)
    const next = signature(file)
    queue = queue.then(async () => {
      const current = await next
      if (known.get(file) === current) return
      known.set(file, current)
      publish(update)
    })
  }
}

function signature(file: string) {
  return stat(file, { bigint: true }).then(
    (info) => [info.size, info.mtimeNs, info.ctimeNs, info.birthtimeNs, info.ino].join(":"),
    () => "missing",
  )
}
