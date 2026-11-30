export * as StatFilter from "./stat-filter.js"

import { statSync } from "node:fs"
import path from "path"

type Update = { readonly path: string; readonly type: "create" | "update" | "delete" }

/**
 * Drops `fs.watch` updates of a file whose metadata did not change.
 *
 * On Windows, NTFS updates a file's last-access time at most once an hour, and Bun's `fs.watch` reports that as a
 * `change`. Any reader then reloaded what watched the file: an agent hook importing a plugin's modules reloaded every
 * Location's plugins once an hour. A read leaves size, modification time and change time as they were; a write, a
 * `chmod` or a replacement moves one of them, or the file's identity.
 */
export function publishChanged<A extends Update>(publish: (update: A) => void, files: readonly string[]) {
  const known = new Map(files.map((file) => [path.resolve(file), signature(file)] as const))
  return (update: A) => {
    const file = path.resolve(update.path)
    const next = signature(file)
    if (known.get(file) === next) return
    known.set(file, next)
    publish(update)
  }
}

function signature(file: string) {
  try {
    const info = statSync(file, { bigint: true })
    return [info.size, info.mtimeNs, info.ctimeNs, info.birthtimeNs, info.ino].join(":")
  } catch {
    return "missing"
  }
}
