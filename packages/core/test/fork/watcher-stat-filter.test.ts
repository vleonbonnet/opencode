import { describe, expect } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Deferred, Effect, Option, Stream } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { withTempDir } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"

const describeNative = process.env.CI ? describe.skip : describe
const it = testEffect(AppNodeBuilder.build(Watcher.node))

describeNative("Watcher on a file that is only read", () => {
  it.live("ignores a read that moves the last-access time, and reports a rewrite of the same content", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const file = path.join(tmp.path, "plugin.ts")
        yield* Effect.promise(async () => {
          await fs.writeFile(file, "export default {}\n")
          // NTFS moves the last-access time of a file last read over an hour ago.
          const info = await fs.stat(file)
          await fs.utimes(file, new Date(Date.now() - 3 * 60 * 60 * 1000), info.mtime)
          await Bun.sleep(500)
        })
        const watcher = yield* Watcher.Service
        const ready = yield* Deferred.make<void>()
        const updates = yield* watcher.subscribe({ path: file, type: "file" }, Deferred.succeed(ready, undefined))
        const seen: string[] = []
        const written = yield* Deferred.make<void>()
        yield* updates.pipe(
          Stream.runForEach((update) =>
            Effect.sync(() => seen.push(update.path)).pipe(Effect.andThen(Deferred.succeed(written, undefined))),
          ),
          Effect.forkScoped,
        )
        yield* Deferred.await(ready)
        yield* Effect.promise(async () => {
          await fs.readFile(file)
          await Bun.sleep(1000)
        })
        expect(seen).toEqual([])
        yield* Effect.promise(() => fs.writeFile(file, "export default {}\n"))
        expect(Option.isSome(yield* Deferred.await(written).pipe(Effect.timeoutOption("5 seconds")))).toBe(true)
        expect(seen[0]).toBe(file)
      }),
    ),
  )
})
