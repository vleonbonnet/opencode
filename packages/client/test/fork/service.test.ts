import { NodeFileSystem } from "@effect/platform-node"
import { expect, test } from "bun:test"
import { Effect, FileSystem } from "effect"
import { Service } from "../../src/effect/service"
import { serviceFixture, stoppedExitCode } from "../fixture/service-fixture"
import { accelerate } from "../fixture/service-timing"

const ensure = accelerate(Service.ensure)

function run<A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem>) {
  return Effect.runPromise(effect.pipe(Effect.provide(NodeFileSystem.layer)))
}

test("reports a service that fails again once restarted, without restarting it twice", async () => {
  await using fixture = await serviceFixture()
  const registration = fixture.registration
  const failed = fixture.spawn("failed-owner")
  await fixture.waitForFile()

  await expect(
    run(ensure({ file: registration, version: "test", command: fixture.command("failed-owner") })),
  ).rejects.toThrow("Background service failed to start")
  const replacement = await Bun.file(registration).json()
  fixture.track(replacement.pid)

  expect(await failed.exited).toBe(stoppedExitCode)
  expect(replacement.pid).not.toBe(failed.pid)
  expect(process.kill(replacement.pid, 0)).toBe(true)
})

test("waits for a running service that is busy, without ending or competing with it", async () => {
  await using fixture = await serviceFixture()
  const registration = fixture.registration
  const busy = fixture.spawn("busy", "1000")
  await fixture.waitForFile()

  const endpoint = await run(
    ensure({ file: registration, version: "test", command: fixture.command("record-start") }, { evictDelay: 10_000 }),
  )

  expect(endpoint.url).toBe((await Bun.file(registration).json()).url)
  expect((await Bun.file(registration).json()).pid).toBe(busy.pid)
  expect(busy.exitCode).toBeNull()
  expect(await Bun.file(registration + ".started").exists()).toBe(false)
})

test("replaces a registration whose process is gone without waiting for the evict delay", async () => {
  await using fixture = await serviceFixture()
  const registration = fixture.registration
  fixture.spawn("hanging")
  await fixture.waitForFile()
  const gone = Bun.spawn([process.execPath, "--version"], { stdout: "ignore" })
  await gone.exited
  await Bun.write(registration, JSON.stringify({ ...(await Bun.file(registration).json()), pid: gone.pid }))

  await run(
    ensure({ file: registration, version: "test", command: fixture.command("delayed", "10") }, { evictDelay: 60_000 }),
  )
  fixture.track((await Bun.file(registration).json()).pid)

  expect((await Bun.file(registration + ".requests").text()).trim().split("\n")).toHaveLength(3)
})
