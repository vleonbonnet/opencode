import { describe, expect, test } from "bun:test"
import path from "path"

describe("tool module load order", () => {
  // A fork import that reaches Session from a module tool.ts imports closes a cycle back to tool.ts. It shows only in a
  // process that loads tool.ts before tool/mcp.ts, as upstream's test/mcp/quirks.test.ts does when it runs alone.
  test("loads tool.ts first in a fresh process", async () => {
    const child = Bun.spawn({
      cmd: [process.execPath, "-e", 'await import("./src/tool.ts")'],
      cwd: path.resolve(import.meta.dir, "../.."),
      stdout: "ignore",
      stderr: "pipe",
    })
    const [stderr, exitCode] = await Promise.all([new Response(child.stderr).text(), child.exited])
    expect(stderr).not.toContain("before initialization")
    expect(exitCode).toBe(0)
  })
})
