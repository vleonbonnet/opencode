export * as AutomationRun from "./run.js"

import { isDeepStrictEqual } from "node:util"
import { and, eq, isNull, lt } from "drizzle-orm"
import { Clock, Effect, Schema } from "effect"
import type { Automation } from "@opencode/schema/automation"
import { Identifier } from "@opencode/schema/identifier"
import type { Database } from "../database/database.js"
import type { SessionMessage } from "../session/message.js"
import type { SessionSchema } from "../session/schema.js"
import { AutomationLifecycle } from "./lifecycle.js"
import { AutomationRunTable } from "./run.sql.js"

// Upstream's automation keeps only its last run, which cannot tell how often it ran nor what its runs did. Each run is
// recorded here, from a few one-line hooks in automation.ts: `begin` as a run starts, `prompted` as it prompts a
// Session, `settled`, `failed` and `expired` on the transitions that settle a run, `ended` when its shell command
// exits, and `prune` from the scheduler's loop.

/** One recorded run of an automation. */
export const RunID = Schema.String.check(Schema.isStartingWith("aur_")).pipe(Schema.brand("Automation.RunID"))
export type RunID = typeof RunID.Type

type Record = AutomationLifecycle.Record
type Run = AutomationLifecycle.Run
type Db = Database.Interface["db"]

/** How long a run's record is kept, past the month a review of the automations reads. */
const KEEP = 35 * 24 * 60 * 60_000
/** How often the scheduler deletes the records of runs older than KEEP. */
const PRUNE_INTERVAL = 60 * 60_000
/** A run's output as its record keeps it, shorter than the last output the automation shows. */
const OUTPUT_BYTES = 4 * 1024

/** What a run's record takes from the start of the run: the automation and claim it read, when, what it prompted. */
interface Facts {
  readonly record: Record
  readonly run: Run
  readonly started: number
  readonly prompted?: { readonly message: SessionMessage.ID; readonly session: SessionSchema.ID }
}

/** What a transition writes for a run. */
interface Entry {
  readonly note: AutomationLifecycle.Note
  /** The run count the run reached, when it was counted. */
  readonly counted?: number
  readonly ended: number
  /** A shell command counts its run as it starts, before its outcome is known. */
  readonly running?: boolean
  /** Whether a code run changed the state it keeps. */
  readonly stateChanged?: boolean
  /** The automation as the run read it, when no `begin` recorded it. */
  readonly read?: Record
}

// By automation and the run count a run started at, from `begin` until the run is recorded.
const runs = new Map<string, Facts>()
const pruned = new WeakMap<Db, number>()
const key = (id: Automation.ID, runCount: number) => `${id}:${runCount}`

/** As RUN of RECORD starts at NOW. */
export const begin = (record: Record, run: Run, now: number) => {
  runs.set(key(record.id, run.runCount), { record, run, started: now })
}

/** As RUN of RECORD prompts SESSION with MESSAGE. */
export const prompted = (record: Record, run: Run, message: SessionMessage.ID, session: SessionSchema.ID) => {
  const facts = runs.get(key(record.id, run.runCount))
  if (facts) runs.set(key(record.id, run.runCount), { ...facts, prompted: { message, session } })
}

/** A pipe step after the transition that settles RUN of RECORD with OUTCOME, which records the run it settled. */
export const settled = (db: Db, record: Record, run: Run, outcome: AutomationLifecycle.Outcome) => {
  const noted = outcome.note?.lastOutcome
  const running = outcome.ran !== undefined && noted === undefined
  // A write settling no run, such as a recheck while automations are disabled or a watch's cursor, passes as it is.
  if (!running && (noted === undefined || noted === "disabled")) return pass
  return recorded(db, record.id, run.runCount, {
    note: outcome.note ?? {},
    counted: outcome.ran === undefined ? undefined : run.runCount + 1,
    ended: outcome.ended,
    running,
    stateChanged:
      record.action.type === "code" && outcome.ran !== undefined
        ? outcome.state !== undefined && !isDeepStrictEqual(outcome.state, run.state)
        : undefined,
  })
}

/** A pipe step after the transition that pauses automation ID, as the run at RUNCOUNT could not go on for REASON. */
export const failed = (db: Db, id: Automation.ID, runCount: number, now: number, reason: string) =>
  recorded(db, id, runCount, { note: { lastOutcome: "failed", lastOutput: reason }, ended: now })

/** A pipe step after the transition that ends automation ID at NOW, as it expired; READ is the automation it read. */
export const expired = (db: Db, id: Automation.ID, now: number, read?: Record) =>
  recorded(db, id, undefined, { note: { lastOutcome: "expired" }, ended: now, read })

const pass = (transition: Transition) => transition

/** A transition of an automation: what it wrote, or undefined when it wrote nothing. */
type Transition = Effect.Effect<Record | undefined>

/**
 * When the transition wrote, records its run in the same transaction; a transition that lost, as when another process
 * recorded the run first, records nothing. A run that did not go through `begin`, such as an automation expiring,
 * started when it ended, due at its slot.
 */
const recorded =
  (db: Db, id: Automation.ID, runCount: number | undefined, entry: Entry) =>
  (transition: Transition): Transition =>
    db
      .transaction(() =>
        transition.pipe(
          Effect.tap((next) => {
            if (next === undefined) return Effect.void
            const facts = runCount === undefined ? undefined : runs.get(key(id, runCount))
            if (runCount !== undefined) runs.delete(key(id, runCount))
            return insert(db, next, facts, entry)
          }),
        ),
      )
      .pipe(Effect.catchTag("SqlError", Effect.die))

const insert = (db: Db, next: Record, facts: Facts | undefined, entry: Entry) => {
  const read = facts?.record ?? entry.read ?? next
  const started = facts?.started ?? entry.ended
  const due = facts ? facts.run.due : AutomationLifecycle.nextDue(read.schedule)
  const prompted = facts?.prompted
  return db
    .insert(AutomationRunTable)
    .values({
      id: RunID.make("aur_" + Identifier.ascending()),
      automation_id: read.id,
      run: entry.counted ?? null,
      name: read.name,
      action_type: read.action.type,
      trigger: facts?.run.trigger ?? read.schedule.trigger,
      due_at: due ?? null,
      time_started: started,
      time_ended: entry.running ? null : entry.ended,
      manual: facts?.run.claim._tag === "Manual",
      outcome:
        entry.note.lastOutcome ?? (started - (due ?? started) >= AutomationLifecycle.LATE_AFTER ? "late" : "fired"),
      output: entry.note.lastOutput === undefined ? null : bounded(entry.note.lastOutput),
      session_id: prompted && prompted.message === entry.note.lastMessageID ? prompted.session : null,
      message_id: entry.note.lastMessageID ?? null,
      state_changed: entry.stateChanged ?? null,
    })
    .run()
    .pipe(Effect.orDie)
}

/** Ends the record of the shell command of automation ID, its RUN, once it exited, OK or not, with OUTPUT. */
export const ended = (db: Db, id: Automation.ID, run: number, ok: boolean, output: string) =>
  Effect.gen(function* () {
    // The run's own record ends whatever became of the automation meanwhile.
    yield* db
      .update(AutomationRunTable)
      .set({
        ...(ok ? {} : { outcome: "failed" as const }),
        output: bounded(output),
        time_ended: yield* Clock.currentTimeMillis,
      })
      .where(
        and(
          eq(AutomationRunTable.automation_id, id),
          eq(AutomationRunTable.run, run),
          isNull(AutomationRunTable.time_ended),
        ),
      )
      .run()
  }).pipe(Effect.orDie)

/**
 * Deletes the records of runs older than KEEP, at most once an interval for each database, and forgets the starts of
 * runs that never settled, such as one interrupted.
 */
export const prune = (db: Db, now: number) => {
  if (now - (pruned.get(db) ?? Number.NEGATIVE_INFINITY) < PRUNE_INTERVAL) return Effect.void
  for (const [name, facts] of runs) if (facts.started < now - KEEP) runs.delete(name)
  return db
    .delete(AutomationRunTable)
    .where(lt(AutomationRunTable.time_started, now - KEEP))
    .run()
    .pipe(
      Effect.orDie,
      Effect.andThen(
        Effect.sync(() => {
          pruned.set(db, now)
        }),
      ),
      Effect.catchCause((cause) => Effect.logError("automation run pruning failed", { cause })),
    )
}

/** TEXT cut to OUTPUT_BYTES of UTF-8, ending in an ellipsis when cut. */
const bounded = (text: string) => {
  if (Buffer.byteLength(text) <= OUTPUT_BYTES) return text
  const { read } = new TextEncoder().encodeInto(text, new Uint8Array(OUTPUT_BYTES - Buffer.byteLength("…")))
  return text.slice(0, read) + "…"
}
