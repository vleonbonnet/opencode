import { describe, expect, test } from "bun:test"
import type { Permission } from "@opencode/schema/permission"
import { PermissionMatch } from "@opencode/core/permission/match"
import { PermissionPolicy } from "@opencode/core/permission/policy"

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

  test("reads a relative file and its absolute path as one name, and other spellings as names of their own", () => {
    const rules = PermissionPolicy.fromRules([
      { action: "read", resource: "/project/*", effect: "deny" },
      { action: "read", resource: "src/*", effect: "allow" },
    ])
    const aliases = (resource: string) => (resource.startsWith("/") ? [] : [`/project/${resource}`])
    const read = (input: { readonly resources: string[]; readonly alternates?: string[][] }) =>
      PermissionMatch.assess({ action: "read", ...input }, rules, { aliases }).effect
    // The last rule matching either form decides.
    expect(read({ resources: ["secret.json"] })).toBe("deny")
    expect(read({ resources: ["src/a.ts"] })).toBe("allow")
    // An alternate the rules deny denies the resource, whatever they say of the resource itself.
    expect(read({ resources: ["src/a.ts"], alternates: [["secret.json"]] })).toBe("deny")
  })

  test("names the absolute path as the spelling an ask rule matched", () => {
    const rule = { action: "read", resource: "/project/*", effect: "ask" } as const
    const input = { action: "read", resources: ["a.ts"] }
    const options = { aliases: (resource: string) => [`/project/${resource}`] }
    expect(PermissionMatch.reasons(input, [PermissionPolicy.fromRules([rule])], options)).toEqual([
      { resource: "a.ts", spelling: "/project/a.ts", rule },
    ])
  })

  test("judges a request that names no resource by the action's blanket rules", () => {
    const effect = (...rules: Permission.Ruleset) =>
      PermissionMatch.assess({ action: "mcp_tool", resources: [] }, PermissionPolicy.fromRules(rules)).effect
    expect(effect()).toBe("ask")
    expect(effect({ action: "mcp_tool", resource: "*", effect: "deny" })).toBe("deny")
    expect(effect({ action: "mcp_tool", resource: "*", effect: "allow" })).toBe("allow")
    expect(effect({ action: "mcp_tool", resource: "only/*", effect: "allow" })).toBe("ask")
  })
})
