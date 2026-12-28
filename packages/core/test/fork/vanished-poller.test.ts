import { expect, test } from "bun:test"
import { VanishedWatch } from "@opencode/core/filesystem/vanished-watch"

// Volumes are told apart by path on macOS and Linux, and by drive on Windows.
test.skipIf(process.platform === "win32")(
  "a volume that does not answer delays neither other volumes nor its own later checks",
  async () => {
    const asked: string[] = []
    const stalled = Promise.withResolvers<boolean>()
    const poller = VanishedWatch.poller((directory) => {
      asked.push(directory)
      return directory.startsWith("/Volumes/nas") ? stalled.promise : Promise.resolve(true)
    })
    const closed: string[] = []
    const add = (directory: string) => poller.add(directory, () => closed.push(directory))
    add("/Volumes/nas/a")
    add("/Volumes/nas/b")
    add("/repo/worktree")

    poller.sweep()
    await Bun.sleep(0)
    expect(closed).toEqual(["/repo/worktree"])

    // The volume still owes its first answer, so nothing more is asked of it.
    poller.sweep()
    await Bun.sleep(0)
    expect(asked).toEqual(["/Volumes/nas/a", "/repo/worktree"])

    stalled.resolve(true)
    await Bun.sleep(0)
    expect(closed).toEqual(["/repo/worktree", "/Volumes/nas/a", "/Volumes/nas/b"])
    expect(poller.directories()).toEqual([])
  },
)

test("keeps a watch added while its directory was being checked", async () => {
  const answer = Promise.withResolvers<boolean>()
  const poller = VanishedWatch.poller(() => answer.promise)
  const closed: string[] = []
  poller.add("/repo/worktree", () => closed.push("before"))
  poller.sweep()
  const stop = poller.add("/repo/worktree", () => closed.push("after"))
  answer.resolve(true)
  await Bun.sleep(0)

  expect(closed).toEqual(["before"])
  expect(poller.directories()).toEqual(["/repo/worktree"])
  stop()
  expect(poller.directories()).toEqual([])
})
