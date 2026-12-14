import { describe, expect } from "bun:test"
import { asc, eq } from "drizzle-orm"
import { Effect, Fiber } from "effect"
import { TestClock } from "effect/testing"
import type { Automation } from "@opencode/core/automation"
import { AutomationRunTable } from "@opencode/core/automation/run.sql"
import { AutomationTable } from "@opencode/core/automation/sql"
import { Database } from "@opencode/core/database/database"
import type { Session } from "@opencode/core/session"
import type { SessionMessage } from "@opencode/core/session/message"

// The upstream layers provide what these effects need. Their service types are local to the upstream file, so the
// hand-off leaves the requirements unchecked, and a missing service fails the test when it runs.
// oxlint-disable-next-line typescript-eslint/no-explicit-any
type Provided = any

/** The automation harness of the upstream Automation tests, which host these. */
export interface Harness {
  readonly it: { readonly effect: (name: string, body: () => Effect.Effect<unknown, unknown, Provided>) => void }
  /** Makes the creating Session in DIRECTORY, resets the fixtures, and returns the Automation service. */
  readonly setup: (directory?: string) => Effect.Effect<Automation.Interface, unknown, Provided>
  readonly sessionID: Session.ID
  /** A directory whose config turns automations on while `toggle.on`. */
  readonly toggleDirectory: string
  readonly toggle: { on: boolean }
  /** Moves pending prompts into the transcript, as a running Session would. */
  readonly deliver: Effect.Effect<void, unknown, Provided>
  readonly messageID: (automation: Automation.Info, run: number) => SessionMessage.ID
  /** Runs EFFECT inside the next wake, which happens while an automation is running. */
  readonly duringWake: (effect: Effect.Effect<void>) => void
}

const setTime = (iso: string) => TestClock.setTime(Date.parse(iso))
const prompt = (text: string) => ({ type: "prompt" as const, prompt: text })
const code = (text: string) => ({ type: "code" as const, code: text })
const every = (value: string) => ({ type: "every" as const, every: value })

const runs = (id: Automation.ID) =>
  Database.Service.use(({ db }) =>
    db
      .select()
      .from(AutomationRunTable)
      .where(eq(AutomationRunTable.automation_id, id))
      .orderBy(asc(AutomationRunTable.time_started), asc(AutomationRunTable.id))
      .all()
      .pipe(Effect.orDie),
  )

export const forkTests = ({ it, setup, sessionID, toggleDirectory, toggle, deliver, messageID, duringWake }: Harness) =>
  describe("run records", () => {
    it.effect("records each run with its slot, outcome, output and the prompt it sent", () =>
      Effect.gen(function* () {
        yield* setTime("2026-10-26T12:00:00Z")
        const automations = yield* setup()
        const automation = yield* automations.create({
          sessionID,
          name: "poll",
          trigger: every("10 minutes"),
          action: prompt("poll"),
        })
        yield* TestClock.adjust("10 minutes")
        yield* automations.tick
        yield* deliver
        yield* automations.runNow(automation.id)
        expect(yield* runs(automation.id)).toMatchObject([
          {
            run: 1,
            name: "poll",
            action_type: "prompt",
            trigger: { type: "every", every: "10 minutes" },
            due_at: Date.parse("2026-10-26T12:10:00Z"),
            time_started: Date.parse("2026-10-26T12:10:00Z"),
            time_ended: Date.parse("2026-10-26T12:10:00Z"),
            manual: false,
            outcome: "fired",
            output: `Prompted ${sessionID}`,
            session_id: sessionID,
            message_id: messageID(automation, 1),
            state_changed: null,
          },
          { run: 2, due_at: null, manual: true, outcome: "fired", message_id: messageID(automation, 2) },
        ])
      }),
    )

    it.effect("records skipped, late, failed and expired slots, but not the checks while automations are off", () =>
      Effect.gen(function* () {
        yield* setTime("2026-10-26T12:00:00Z")
        const automations = yield* setup()
        const automation = yield* automations.create({
          sessionID,
          name: "poll",
          trigger: every("10 minutes"),
          expires: "2026-10-26T13:30:00Z",
          action: prompt("poll"),
        })
        yield* TestClock.adjust("10 minutes")
        yield* automations.tick
        // The first prompt is still waiting, so the next slot is skipped.
        yield* TestClock.adjust("10 minutes")
        yield* automations.tick
        yield* deliver
        // Downtime: the next run comes late.
        yield* setTime("2026-10-26T12:55:00Z")
        yield* automations.tick
        yield* deliver
        // A slot that only comes up after the automation expired ends it.
        yield* setTime("2026-10-26T14:00:00Z")
        yield* automations.tick
        expect((yield* runs(automation.id)).map((run) => [run.run, run.outcome])).toEqual([
          [1, "fired"],
          [null, "skipped"],
          [2, "late"],
          [null, "expired"],
        ])
      }),
    )

    it.effect("records nothing for the hourly checks while its location has automations off", () =>
      Effect.gen(function* () {
        const automations = yield* setup(toggleDirectory)
        toggle.on = true
        const automation = yield* automations.create({
          sessionID,
          name: "off",
          trigger: every("1 minute"),
          action: prompt("off"),
        })
        toggle.on = false
        yield* TestClock.adjust("1 minute")
        yield* automations.tick
        const { db } = yield* Database.Service
        const row = yield* db.select().from(AutomationTable).where(eq(AutomationTable.id, automation.id)).get()
        expect(row?.last_outcome).toBe("disabled")
        expect(yield* runs(automation.id)).toEqual([])
      }),
    )

    it.effect("records a failed program with its reason and no run count", () =>
      Effect.gen(function* () {
        const automations = yield* setup()
        const automation = yield* automations.create({
          sessionID,
          name: "broken",
          trigger: every("1 minute"),
          action: code(`console.log("checking"); throw new Error("no answer")`),
        })
        yield* TestClock.adjust("1 minute")
        yield* automations.tick
        const [run] = yield* runs(automation.id)
        expect(run).toMatchObject({ run: null, action_type: "code", outcome: "failed", session_id: null })
        expect(run?.output).toContain("no answer")
        expect(run?.output).toContain("checking")
      }),
    )

    it.effect("tells whether a program changed its state, and the session its send prompted", () =>
      Effect.gen(function* () {
        const automations = yield* setup()
        const automation = yield* automations.create({
          sessionID,
          name: "watch",
          trigger: every("1 minute"),
          action: code(`
            if (runs === 0) return { state: { seen: 1 } }
            if (runs === 1) return { state: { seen: 1 } }
            return { state: { seen: 2 }, send: { prompt: "seen 2" } }
          `),
        })
        for (const _ of [1, 2, 3]) {
          yield* TestClock.adjust("1 minute")
          yield* automations.tick
        }
        expect(yield* runs(automation.id)).toMatchObject([
          { run: 1, state_changed: true, session_id: null, message_id: null },
          { run: 2, state_changed: false, session_id: null, message_id: null },
          { run: 3, state_changed: true, session_id: sessionID, message_id: messageID(automation, 3) },
        ])
      }),
    )

    it.effect("records nothing when another process recorded the run meanwhile", () =>
      Effect.gen(function* () {
        const automations = yield* setup()
        const automation = yield* automations.create({
          sessionID,
          name: "poll",
          trigger: every("1 minute"),
          action: prompt("poll"),
        })
        yield* TestClock.adjust("1 minute")
        const { db } = yield* Database.Service
        duringWake(
          db
            .update(AutomationTable)
            .set({ run_count: 1, last_output: "other" })
            .where(eq(AutomationTable.id, automation.id))
            .run()
            .pipe(Effect.orDie, Effect.asVoid),
        )
        yield* automations.tick
        expect(yield* runs(automation.id)).toEqual([])
      }),
    )

    it.effect("keeps the runs of a deleted automation, and deletes runs older than 35 days", () =>
      Effect.gen(function* () {
        yield* setTime("2026-10-01T12:00:00Z")
        const automations = yield* setup()
        const automation = yield* automations.create({
          sessionID,
          name: "once",
          trigger: { type: "at", at: "in 1 minute" },
          action: prompt("once"),
        })
        yield* TestClock.adjust("1 minute")
        yield* automations.tick
        yield* automations.remove(automation.id)
        expect(yield* runs(automation.id)).toMatchObject([{ run: 1, name: "once", outcome: "fired" }])

        // A day later another automation runs: the deleted one's run is recent and stays.
        yield* setTime("2026-10-02T12:00:00Z")
        const poll = yield* automations.create({
          sessionID,
          name: "poll",
          trigger: every("1 hour"),
          action: prompt("poll"),
        })
        const first = yield* Effect.forkChild(automations.run)
        yield* Effect.repeat(Effect.yieldNow, { times: 10 })
        yield* Fiber.interrupt(first)
        expect(yield* runs(automation.id)).toHaveLength(1)

        // Past 35 days it goes, while the newer automation's record stays.
        yield* setTime("2026-11-06T12:00:00Z")
        yield* automations.runNow(poll.id)
        const second = yield* Effect.forkChild(automations.run)
        yield* Effect.repeat(Effect.yieldNow, { times: 10 })
        yield* Fiber.interrupt(second)
        expect(yield* runs(automation.id)).toEqual([])
        expect((yield* runs(poll.id)).some((run) => run.manual)).toBe(true)
      }),
    )
  })
