import { afterAll, beforeAll, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { MountedCwd } from "@opencode/util/mounted-cwd"

const macTest = test.skipIf(process.platform !== "darwin")
let cwd = ""
beforeAll(async () => {
  cwd = await realpath(await mkdtemp(path.join(tmpdir(), "mounted cwd-")))
})
afterAll(() => rm(cwd, { recursive: true, force: true }))

function run(file: string, args: string[], options: { shell?: boolean; env?: Record<string, string> } = {}) {
  return new Promise<{ pid?: number; code: number | null; output: string }>((resolve, reject) => {
    const child = spawn(...MountedCwd.wrap(file, args, { cwd, ...options }, () => true))
    let output = ""
    child.stdout?.on("data", (chunk) => (output += chunk))
    child.on("error", reject)
    child.on("close", (code) => resolve({ pid: child.pid, code, output }))
  })
}

macTest("runs the command in the directory, as the process that was started, with its arguments intact", async () => {
  const script = 'console.log(JSON.stringify([process.pid, process.cwd(), process.argv.slice(1)])); process.exit(3)'
  const args = ["a b", '"$HOME"', "", "--", "x=y"]
  const result = await run(process.execPath, ["-e", script, ...args])

  expect(JSON.parse(result.output)).toEqual([result.pid, cwd, args])
  expect(result.code).toBe(3)
})

macTest("leaves the environment alone but for the working directory", async () => {
  expect((await run("/usr/bin/env", [], { env: { ONLY: "1" } })).output.trim().split("\n").toSorted()).toEqual([
    "ONLY=1",
    `PWD=${cwd}`,
  ])
})

macTest("runs a command line in a shell", async () => {
  expect((await run('test "$PWD" = "$(pwd)" && echo', ["$((1 + 1))"], { shell: true })).output).toBe("2\n")
})

macTest("fails to start a program that does not exist", async () => {
  await expect(run("no-such-program", [])).rejects.toMatchObject({ code: "ENOENT" })
})

test("leaves a command in a local directory as it is", () => {
  const options = { cwd: tmpdir() }
  expect(MountedCwd.wrap("git", ["status"], options, () => false)).toEqual(["git", ["status"], options])
})
