import { sql } from "drizzle-orm"
import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core"
import type { Schema } from "effect"
import type { Automation } from "@opencode/schema/automation"
import type { Agent } from "@opencode/schema/agent"
import type { ProjectID } from "@opencode/schema/project-id"
import { Timestamps } from "../database/schema.sql.js"
import type { SessionMessage } from "../session/message.js"
import type { SessionSchema } from "../session/schema.js"

export const AutomationTable = sqliteTable(
  "automation",
  {
    id: text().$type<Automation.ID>().primaryKey(),
    project_id: text().$type<ProjectID>().notNull(),
    /** The Session that created it. No foreign key: deleting that Session keeps the automation. */
    session_id: text().$type<SessionSchema.ID>(),
    /** Where it runs, recorded at creation. */
    directory: text().notNull(),
    name: text().notNull(),
    trigger: text({ mode: "json" }).$type<Automation.Trigger>().notNull(),
    tz: text().notNull(),
    action: text({ mode: "json" }).$type<Automation.Action>().notNull(),
    status: text().$type<Automation.Status>().notNull().default("active"),
    next_due_at: integer(),
    expires_at: integer(),
    run_count: integer().notNull().default(0),
    failures: integer().notNull().default(0),
    last_run_at: integer(),
    last_message_id: text().$type<SessionMessage.ID>(),
    last_outcome: text().$type<Automation.Outcome>(),
    last_output: text(),
    /** The loop leaves a due row alone until then, e.g. while its location has automations turned off. */
    retry_at: integer(),
    /** Code action state persisted across runs. */
    state: text({ mode: "json" }).$type<Schema.Json>(),
    /** The authorizing agent and resume point. No cursor before the first open; null means no replay. */
    event_position: text({ mode: "json" }).$type<{
      agent: Agent.ID
      cursor?: string | null
    }>(),
    ...Timestamps,
  },
  (table) => [
    index("automation_project_idx").on(table.project_id),
    index("automation_session_idx").on(table.session_id),
    // Active watches have no due time; both they and timers belong in the scheduler's index.
    index("automation_active_idx")
      .on(table.next_due_at)
      .where(sql`${table.status} = 'active'`),
  ],
)

/**
 * What came of each slot or event an automation handled, kept for a while after the automation itself is replaced or
 * deleted, so that how often it ran and what each run did can be read back.
 */
export const AutomationRunTable = sqliteTable(
  "automation_run",
  {
    id: text().$type<Automation.RunID>().primaryKey(),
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
