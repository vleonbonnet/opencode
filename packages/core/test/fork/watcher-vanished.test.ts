import { describe, expect } from "bun:test"
import { mkdirSync, rmSync } from "fs"
import fs from "fs/promises"
import path from "path"
import { Deferred, Effect, Fiber, Option, Stream } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { VanishedWatch } from "@opencode/core/filesystem/vanished-watch"
import { withTempDir } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"

const describeNative = process.env.CI ? describe.skip : describe
const it = testEffect(AppNodeBuilder.build(Watcher.node))
const windowsTest = process.platform === "win32" ? it.live : it.live.skip
const macTest = process.platform === "darwin" ? it.live : it.live.skip

const watchFile = (file: string) =>
  Effect.gen(function* () {
    const watcher = yield* Watcher.Service
    const ready = yield* Deferred.make<void>()
    const updates = yield* watcher.subscribe({ path: file, type: "file" }, Deferred.succeed(ready, undefined))
    const fiber = yield* updates.pipe(Stream.runCollect, Effect.forkScoped)
    yield* Deferred.await(ready)
    return fiber
  })

// The least CPU this process spends in any of three spells of `ms`, user and kernel together: a watch that spins fills
// them all, while other work, such as a collection after the tests before, fills one.
const cpuOver = (ms: number) =>
  Effect.promise(async () => {
    const spells: number[] = []
    while (spells.length < 3) {
      const before = process.cpuUsage()
      await Bun.sleep(ms)
      const used = process.cpuUsage(before)
      spells.push((used.user + used.system) / 1000)
    }
    return Math.min(...spells)
  })

describeNative("Watcher on a vanished directory", () => {
  it.live("ends every file watch of a deleted directory and stops using CPU", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const directory = path.join(tmp.path, "worktree")
        yield* Effect.promise(async () => {
          await fs.mkdir(directory)
          await fs.writeFile(path.join(directory, "AGENTS.md"), "agents")
        })
        // Two watches of one directory, as instruction discovery does for AGENTS.md and CLAUDE.md.
        const agents = yield* watchFile(path.join(directory, "AGENTS.md"))
        const claude = yield* watchFile(path.join(directory, "CLAUDE.md"))
        yield* Effect.promise(() => fs.rm(directory, { recursive: true, force: true }))
        const ended = yield* Fiber.joinAll([agents, claude]).pipe(Effect.timeoutOption("5 seconds"))
        expect(Option.isSome(ended)).toBe(true)
        expect(yield* cpuOver(1000)).toBeLessThan(400)
      }),
    ),
  )

  // Only libuv on Windows keeps a deleted directory's watch alive; inotify drops it itself.
  windowsTest("ends the watch of a deleted directory that is recreated at once", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const directory = path.join(tmp.path, "worktree")
        yield* Effect.promise(() => fs.mkdir(directory))
        const agents = yield* watchFile(path.join(directory, "AGENTS.md"))
        // In one tick, so the directory exists again before the watch hears it was deleted.
        yield* Effect.sync(() => {
          rmSync(directory, { recursive: true, force: true })
          mkdirSync(directory)
        })
        expect(Option.isSome(yield* Fiber.join(agents).pipe(Effect.timeoutOption("5 seconds")))).toBe(true)
      }),
    ),
  )

  it.live("keeps the watch while other entries of the directory are renamed", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const file = path.join(tmp.path, "AGENTS.md")
        yield* Effect.promise(() => fs.writeFile(file, "agents"))
        const watcher = yield* Watcher.Service
        const ready = yield* Deferred.make<void>()
        const updates = yield* watcher.subscribe({ path: file, type: "file" }, Deferred.succeed(ready, undefined))
        const first = yield* updates.pipe(Stream.runHead, Effect.forkScoped)
        yield* Deferred.await(ready)
        yield* Effect.promise(async () => {
          await fs.writeFile(path.join(tmp.path, "other.md"), "other")
          await fs.rename(path.join(tmp.path, "other.md"), path.join(tmp.path, "moved.md"))
          await Bun.sleep(300)
          await fs.writeFile(file, "changed")
        })
        const update = yield* Fiber.join(first).pipe(Effect.timeoutOption("5 seconds"))
        expect(Option.flatten(update).pipe(Option.map((item) => item.path))).toEqual(Option.some(file))
      }),
    ),
  )

  // macOS reports nothing when a watched directory is deleted, so a timer checks that it still exists.
  macTest("keeps the watch of a directory that still exists, and stops checking once no watch is left", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const directory = path.join(tmp.path, "kept")
        const file = path.join(directory, "AGENTS.md")
        yield* Effect.promise(async () => {
          await fs.mkdir(directory)
          await fs.writeFile(file, "agents")
        })
        const watcher = yield* Watcher.Service
        const ready = yield* Deferred.make<void>()
        const updates = yield* watcher.subscribe({ path: file, type: "file" }, Deferred.succeed(ready, undefined))
        const first = yield* updates.pipe(Stream.runHead, Effect.forkScoped)
        yield* Deferred.await(ready)
        expect(VanishedWatch.pollingDirectories()).toContain(directory)
        yield* Effect.promise(async () => {
          await Bun.sleep(VanishedWatch.POLL_MS + 500)
          await fs.writeFile(file, "changed")
        })
        const update = yield* Fiber.join(first).pipe(Effect.timeoutOption("5 seconds"))
        expect(Option.flatten(update).pipe(Option.map((item) => item.path))).toEqual(Option.some(file))
        // The watch ended with its subscriber, so the directory is no longer checked.
        yield* Effect.promise(() => Bun.sleep(100))
        expect(VanishedWatch.pollingDirectories()).not.toContain(directory)
      }),
    ),
  )
})
