export * as MsysRoot from "./msys-root.js"

import { spawnSync } from "child_process"

/**
 * Fork: under MSYS2, the shell names files below its own install folder with paths such as `/tmp/x` or `/home/val`,
 * which Windows resolves against the current drive (`C:\tmp\x`), another file. File paths are mapped onto that folder,
 * which `cygpath -m /` names, asked once. Shell names are not: `FSUtil.windowsPath` keeps a POSIX bash path as it is,
 * which shell selection reads as "use Git Bash".
 */

const state: { root?: string | null } = {}

/** The MSYS2 install folder in mixed form (`C:/tools/msys64`); undefined outside MSYS2, or when cygpath fails. */
export function root(): string | undefined {
  if (state.root === undefined) state.root = ask()
  return state.root ?? undefined
}

function ask(): string | null {
  if (process.platform !== "win32" || !process.env.MSYSTEM) return null
  const result = spawnSync("cygpath", ["-m", "/"], { encoding: "utf8", windowsHide: true, timeout: 5_000 })
  const value = result.status === 0 && typeof result.stdout === "string" ? result.stdout.trim() : ""
  return /^[A-Za-z]:\//.test(value) ? value.replace(/\/+$/, "") : null
}

// The drive paths FSUtil.windowsPath already maps: /c, /c/…, /C:/…, /cygdrive/c/…, /mnt/c/….
const DRIVE = /^\/(?:[a-zA-Z]:?(?:[\\/]|$)|cygdrive\/[a-zA-Z](?:\/|$)|mnt\/[a-zA-Z](?:\/|$))/

/** P below the MSYS2 install folder when it is a path under MSYS2's root; see {@link under}. */
export function map(p: string): string {
  return under(p, root())
}

/**
 * P below BASE, the MSYS2 install folder, when P is an absolute path under MSYS2's root (`/tmp/x`, `/home/val`); P itself
 * when it is a drive path, a UNC path, relative, or when there is no BASE.
 */
export function under(p: string, base: string | undefined): string {
  if (!base || !p.startsWith("/") || p.startsWith("//") || DRIVE.test(p)) return p
  return base + p
}
