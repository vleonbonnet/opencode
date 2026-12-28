import { expect, test } from "bun:test"
import { Effect } from "effect"
import { MountedWatch } from "@opencode/core/filesystem/mounted-watch"

const until = async (condition: () => boolean) => {
  const deadline = Date.now() + 10_000
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for the condition")
    await Bun.sleep(1)
  }
}

test("reports a file that changed, and not one whose volume gave no answer", async () => {
  const signatures: Record<string, string | undefined> = { a: "1", b: "1" }
  let asked = 0
  const watch = MountedWatch.make((file) => {
    asked += 1
    return Promise.resolve(signatures[file])
  }, 1)
  const updates: string[] = []
  const subscription = await Effect.runPromise(watch.subscribe(["a", "b"], (update) => updates.push(update.path)))
  const polled = async () => {
    const before = asked
    await until(() => asked > before + 4)
  }

  signatures.b = undefined
  await polled()
  expect(updates).toEqual([])

  signatures.a = "2"
  signatures.b = "1"
  await polled()
  expect(updates).toEqual(["a"])

  await subscription.unsubscribe()
  signatures.a = "3"
  await Bun.sleep(10)
  expect(updates).toEqual(["a"])
})
