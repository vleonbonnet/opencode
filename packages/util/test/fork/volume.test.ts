import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdtemp, rm, symlink } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import path from "node:path"
import { Volume } from "@opencode/util/volume"

let directory = ""
beforeAll(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "volume-"))
})
afterAll(() => rm(directory, { recursive: true, force: true }))

test.skipIf(process.platform === "win32")("finds the volume behind links, whether or not it is mounted", async () => {
  await symlink("/Volumes/nas-that-is-not-there", path.join(directory, "nas"))
  await symlink("nas/projects", path.join(directory, "projects"))

  expect(Volume.of("/Volumes/nas-that-is-not-there/a/b")).toBe("/Volumes/nas-that-is-not-there")
  expect(Volume.of(path.join(directory, "projects", "app", "file"))).toBe("/Volumes/nas-that-is-not-there")
  expect(Volume.mounted(path.join(directory, "projects"))).toBe(true)
})

test("counts the home directory, a missing file and a link that loops as local", async () => {
  await symlink("loop", path.join(directory, "loop"))

  expect(Volume.mounted(homedir())).toBe(false)
  expect(Volume.mounted(path.join(homedir(), "no-such-directory", "file"))).toBe(false)
  if (process.platform !== "win32") expect(Volume.mounted(path.join(directory, "loop", "file"))).toBe(false)
})
