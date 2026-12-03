import { describe, expect, test } from "bun:test"
import { Machine } from "@opencode/schema/machine"
import { Workspace } from "@opencode/schema/workspace"
import { Schema } from "effect"
import { PermissionMatch } from "@opencode/core/permission/match"

// match.ts copies the patterns of Machine.Name and Workspace.ID so the shell policy bundle needs no schemas.
describe("PermissionMatch", () => {
  const prefixes = [
    "gpu",
    "win",
    "local",
    "a",
    "ab",
    "Gpu",
    "gpu_1",
    "a".repeat(63),
    "a".repeat(64),
    "wrk_1",
    "wrk_",
    "wrk_a-B_9",
    "wrk_a.b",
    "C",
  ]

  test("knows a machine name as Machine.Name does", () => {
    const isMachineName = Schema.is(Machine.Name)
    expect(prefixes.map(PermissionMatch.isMachineName)).toEqual(prefixes.map((prefix) => isMachineName(prefix)))
  })

  test("knows a workspace ID as Workspace.ID does", () => {
    const isWorkspaceID = Schema.is(Workspace.ID)
    expect(prefixes.map(PermissionMatch.isWorkspaceID)).toEqual(prefixes.map((prefix) => isWorkspaceID(prefix)))
  })

  test("ignores case on Windows paths after a workspace prefix and keeps it on POSIX ones", () => {
    const posix = { caseInsensitive: true }
    expect(PermissionMatch.ignoresCase("read", "wrk_abc:/workspace/Secret", posix)).toBe(false)
    expect(PermissionMatch.ignoresCase("read", "wrk_abc:C:/Windows", { caseInsensitive: false })).toBe(true)
    expect(PermissionMatch.ignoresCase("read", "local:C:/Windows", { caseInsensitive: false })).toBe(true)
    expect(PermissionMatch.ignoresCase("read", "win:\\\\server\\share", { caseInsensitive: false })).toBe(true)
  })

  test("follows a paired machine's case, then the Location's, for its POSIX paths", () => {
    const options = {
      caseInsensitive: false,
      machineCaseInsensitive: (machine: string) => machine === "mac" || undefined,
    }
    expect(PermissionMatch.ignoresCase("read", "mac:/Users/x", options)).toBe(true)
    expect(PermissionMatch.ignoresCase("read", "box:/work", options)).toBe(false)
    expect(PermissionMatch.ignoresCase("read", "box:/work", { caseInsensitive: true })).toBe(true)
    // `local` is the server's own machine, so its POSIX paths follow the Location.
    expect(
      PermissionMatch.ignoresCase("read", "local:/work", {
        caseInsensitive: false,
        machineCaseInsensitive: () => true,
      }),
    ).toBe(false)
  })
})
