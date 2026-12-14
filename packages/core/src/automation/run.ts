export * as AutomationRun from "./run.js"

import { isDeepStrictEqual } from "node:util"
import { and, eq, isNull, lt, sql } from "drizzle-orm"
import { Clock, Effect, Schema } from "effect"
import { Identifier } from "@opencode/schema/identifier"
import type { Database } from "../database/database.js"
import type { SessionMessage } from "../session/message.js"
import type { SessionSchema } from "../session/schema.js"
import type { AutomationEvent } from "./event.js"
import { AutomationRunTable } from "./run.sql.js"
import type { AutomationTable } from "./sql.js"

// Upstream's automation keeps only its last run, which cannot tell how often it ran nor what its runs did. Each run is
// recorded here, from a few one-line hooks in automation.ts: `begin` as a run starts, `prompted` as it prompts a
// Session, `recorded` on the write that settles it, `ended` when its shell command exits, and `prune` from the
// scheduler's loop.

/** One recorded run of an automation. */
export const RunID = Schema.String.check(Schema.isStartingWith("aur_")).pipe(Schema.brand("Automation.RunID"))
export type RunID = typeof RunID.Type

type Row = typeof AutomationTable.$inferSelect
type Db = Database.Interface["db"]

/** How long a run's record is kept, past the month a review of the automations reads. */
const KEEP = 35 * 24 * 60 * 60_000
/** How often the scheduler deletes the records of runs older than KEEP. */
const PRUNE_INTERVAL = 60 * 60_000
/** A run's output as its record keeps it, shorter than the last output the automation shows. */
const OUTPUT_BYTES = 4 * 1024
/** A run this far past its due time is late, as upstream's LATE_AFTER says. */
const LATE_AFTER = 60_000

/** What a run's record takes from the start of the run: when, the slot it was due at, whether by hand, what it prompted. */
interface Facts {
  readonly started: number
  readonly due: number | null
  readonly manual: boolean
  readonly prompted?: { readonly message: SessionMessage.ID; readonly session: SessionSchema.ID }
}

// By the row a run read: each run reads its automation's row anew.
const runs = new WeakMap<Row, Facts>()
const pruned = new WeakMap<Db, number>()

/** As ROW starts running at NOW: the slot it was due at, unless an EVENT or a hand (MANUAL) started it. */
export const begin = (row: Row, now: number, event?: AutomationEvent.Message, manual = false) => {
  runs.set(row, { started: now, due: event || manual ? null : row.next_due_at, manual })
}

/** As the run of ROW prompts SESSION with MESSAGE. */
export const prompted = (row: Row, message: SessionMessage.ID, session: SessionSchema.ID) => {
  const facts = runs.get(row)
  if (facts) runs.set(row, { ...facts, prompted: { message, session } })
}

/**
 * A pipe step after the UPDATE that writes VALUES to ROW: when the write settles a run, records it in the same
 * transaction, unless the write lost, as when another process recorded the run first. A write settling no run, such as
 * a recheck while automations are disabled or a watch's cursor, passes as it is. A run that did not go through `begin`,
 * such as an automation expiring, started when the write says it was updated, due at its slot.
 */
export const recorded =
  (db: Db, row: Row, values: Partial<Row>) =>
  <A, E, R>(update: Effect.Effect<A, E, R>) => {
    const outcome = values.last_outcome
    // A shell command counts its run as it starts, before its outcome is known.
    const running = values.run_count !== undefined && outcome === undefined
    if (!running && (outcome === undefined || outcome === "disabled")) return update
    return db.transaction(() =>
      Effect.gen(function* () {
        const result = yield* update
        const changed = yield* db.get<{ value: number }>(sql`SELECT changes() AS value`)
        if (!changed?.value) return result
        const facts = runs.get(row)
        const started = facts?.started ?? values.time_updated ?? (yield* Clock.currentTimeMillis)
        const due = facts ? facts.due : row.next_due_at
        yield* db
          .insert(AutomationRunTable)
          .values({
            id: RunID.make("aur_" + Identifier.ascending()),
            automation_id: row.id,
            run: values.run_count ?? null,
            name: row.name,
            action_type: row.action.type,
            trigger: row.trigger,
            due_at: due,
            time_started: started,
            time_ended: running ? null : yield* Clock.currentTimeMillis,
            manual: facts?.manual ?? false,
            outcome: outcome ?? (started - (due ?? started) >= LATE_AFTER ? "late" : "fired"),
            output: values.last_output == null ? null : bounded(values.last_output),
            session_id:
              facts?.prompted && facts.prompted.message === values.last_message_id ? facts.prompted.session : null,
            message_id: values.last_message_id ?? null,
            state_changed:
              row.action.type === "code" && values.run_count !== undefined
                ? values.state !== undefined && !isDeepStrictEqual(values.state, row.state)
                : null,
          })
          .run()
        return result
      }),
    )
  }

/** Ends the record of ROW's shell command, its RUN, once it exited, OK or not, with OUTPUT. */
export const ended = (db: Db, row: Row, run: number, ok: boolean, output: string) =>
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
          eq(AutomationRunTable.automation_id, row.id),
          eq(AutomationRunTable.run, run),
          isNull(AutomationRunTable.time_ended),
        ),
      )
      .run()
  }).pipe(Effect.orDie)

/** Deletes the records of runs older than KEEP, at most once an interval for each database. */
export const prune = (db: Db, now: number) =>
  now - (pruned.get(db) ?? Number.NEGATIVE_INFINITY) < PRUNE_INTERVAL
    ? Effect.void
    : db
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

/** TEXT cut to OUTPUT_BYTES of UTF-8, ending in an ellipsis when cut. */
const bounded = (text: string) => {
  if (Buffer.byteLength(text) <= OUTPUT_BYTES) return text
  const { read } = new TextEncoder().encodeInto(text, new Uint8Array(OUTPUT_BYTES - Buffer.byteLength("…")))
  return text.slice(0, read) + "…"
}
