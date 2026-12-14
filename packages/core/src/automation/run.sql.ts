import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core"
import type { Automation } from "@opencode/schema/automation"
import type { SessionMessage } from "../session/message.js"
import type { SessionSchema } from "../session/schema.js"
import type { RunID } from "./run.js"

/**
 * What came of each slot or event an automation handled, kept for a while after the automation itself is replaced or
 * deleted, so that how often it ran and what each run did can be read back.
 */
export const AutomationRunTable = sqliteTable(
  "automation_run",
  {
    id: text().$type<RunID>().primaryKey(),
    /** No foreign key: the runs outlive the automation. */
    automation_id: text().$type<Automation.ID>().notNull(),
    /** The run count this run reached, or null for one that ran nothing, such as a skipped or failed slot. */
    run: integer(),
    /** The automation's name, action type and trigger when it ran. The trigger is unknown for imported runs. */
    name: text().notNull(),
    action_type: text().$type<Automation.Action["type"]>().notNull(),
    trigger: text({ mode: "json" }).$type<Automation.Trigger>(),
    due_at: integer(),
    time_started: integer().notNull(),
    /** Null while a shell command still runs. */
    time_ended: integer(),
    manual: integer({ mode: "boolean" }).notNull().default(false),
    outcome: text().$type<Automation.Outcome>().notNull(),
    output: text(),
    /** The Session the run prompted, and the prompt's message. */
    session_id: text().$type<SessionSchema.ID>(),
    message_id: text().$type<SessionMessage.ID>(),
    /** Whether a code run changed the state it keeps; null for other actions. */
    state_changed: integer({ mode: "boolean" }),
  },
  (table) => [
    index("automation_run_time_idx").on(table.time_started),
    index("automation_run_automation_idx").on(table.automation_id, table.time_started),
  ],
)
