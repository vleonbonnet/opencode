import { describe, expect, test } from "bun:test"
import { PermissionMatch } from "@opencode/core/permission/match"

describe("PermissionMatch", () => {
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
