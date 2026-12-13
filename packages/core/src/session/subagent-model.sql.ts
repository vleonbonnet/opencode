import { sqliteTable, text } from "drizzle-orm/sqlite-core"
import type { Model } from "@opencode/schema/model"
import { Timestamps } from "../database/schema.sql.js"
import type { SessionSchema } from "./schema.js"
import { SessionTable } from "./sql.js"

/** The parent's model that a subagent Session took when nothing chose one for it. */
export const SubagentModelTable = sqliteTable("subagent_model", {
  session_id: text()
    .$type<SessionSchema.ID>()
    .primaryKey()
    .references(() => SessionTable.id, { onDelete: "cascade" }),
  model: text({ mode: "json" }).$type<Model.Ref>().notNull(),
  ...Timestamps,
})
