import { expect, test } from "bun:test"
import { volumePoller } from "@opencode/core/filesystem/volume-poller"

// Volumes are told apart by path on macOS and Linux, and by drive on Windows.
test.skipIf(process.platform === "win32")("a volume that does not answer delays only its own targets", async () => {
  const asked: string[] = []
  const stalled = Promise.withResolvers<string>()
  const poller = volumePoller((target) => {
    asked.push(target)
    return target.startsWith("/Volumes/nas") ? stalled.promise : Promise.resolve("local")
  }, 60_000)
  const answers: string[] = []
  const stops = ["/Volumes/nas/a", "/Volumes/nas/b", "/repo/worktree"].map((target) =>
    poller.add(target, (answer) => answers.push(`${target} ${answer}`)),
  )

  poller.sweep()
  await Bun.sleep(0)
  expect(answers).toEqual(["/repo/worktree local"])

  // The volume still owes its first answer, so nothing more is asked of it.
  poller.sweep()
  await Bun.sleep(0)
  expect(asked).toEqual(["/Volumes/nas/a", "/repo/worktree", "/repo/worktree"])

  stalled.resolve("nas")
  await Bun.sleep(0)
  expect(answers.slice(2)).toEqual(["/Volumes/nas/a nas", "/Volumes/nas/b nas"])
  stops.forEach((stop) => stop())
  expect(poller.targets()).toEqual([])
})

test("an answer reaches only the listeners that were there when it was asked for", async () => {
  const answer = Promise.withResolvers<boolean>()
  const poller = volumePoller(() => answer.promise, 60_000)
  const told: string[] = []
  const stops = [poller.add("/repo", () => told.push("before")), poller.add("/repo", () => told.push("stopped"))]
  poller.sweep()
  stops.push(poller.add("/repo", () => told.push("after")))
  stops[1]?.()
  answer.resolve(true)
  await Bun.sleep(0)

  expect(told).toEqual(["before"])
  stops.forEach((stop) => stop())
})
