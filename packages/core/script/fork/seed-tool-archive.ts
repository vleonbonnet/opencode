// Seed the tool-definition archive with definitions earlier builds sent, so Sessions recorded before tool declarations
// existed keep their prompt cache and thinking across the upgrade (see src/session/cache/tools.ts).
//
//   bun run --cwd packages/core script/fork/seed-tool-archive.ts [--db PATH] [--dry-run]
//
// Run it before the new build sends its first request. It writes only `tool-definition:<hash>` rows of the `kv` table,
// which the running build never reads, so the service may keep running. Each definition is first lowered as the
// product sends it and hashed as the cache ledger does; a definition whose hash differs from the one recorded in
// tool-archive-seed.json is refused and nothing is written.

import { Database } from "bun:sqlite"
import path from "node:path"
import { Global } from "@opencode/util/global"
import { AnthropicMessages } from "@opencode/ai/protocols"
import { Auth } from "@opencode/ai/route"
import { ToolDefinition } from "@opencode/ai/effect"
import { Effect, Schema } from "effect"
import { CacheTools } from "../../src/session/cache/tools.js"

const args = process.argv.slice(2)
const option = (name: string) => {
  const index = args.indexOf(name)
  return index === -1 ? undefined : args[index + 1]
}
const dryRun = args.includes("--dry-run")
// The service's database: OPENCODE_DB, else opencode.db in the data directory, as the release builds open it.
const file = path.resolve(Global.Path.data, option("--db") ?? process.env.OPENCODE_DB ?? "opencode.db")

const Seed = Schema.Array(
  Schema.Struct({ hash: Schema.String, source: Schema.String, definition: Schema.toCodecJson(ToolDefinition) }),
)
const seeds = Schema.decodeUnknownSync(Seed)(await Bun.file(path.join(import.meta.dir, "tool-archive-seed.json")).json())

// Every Claude route the ledger recorded these hashes on speaks Anthropic Messages, which lowers a tool the same way.
const model = AnthropicMessages.route
  .with({ endpoint: { baseURL: "https://api.anthropic.com/v1" }, auth: Auth.none })
  .model({ id: "claude-opus-5-5" })
for (const seed of seeds) {
  const key = await Effect.runPromise(CacheTools.keyOf(model, seed.definition))
  if (key !== seed.hash) {
    console.error(`refused: ${seed.definition.name} hashes to ${key}, not ${seed.hash}; nothing was written`)
    process.exit(1)
  }
  console.log(`verified ${seed.definition.name}: lowered and hashed as the ledger does, ${key}`)
}

const db = new Database(file, { readwrite: true, create: false })
db.exec("PRAGMA busy_timeout = 10000")
if (!db.query("select name from sqlite_master where type = 'table' and name = 'kv'").get()) {
  console.error(`refused: ${file} has no kv table; is it OpenCode's database?`)
  process.exit(1)
}
const encode = Schema.encodeSync(Schema.toCodecJson(CacheTools.Archived))
const now = Date.now()
for (const seed of seeds) {
  const key = `${CacheTools.ARCHIVE_PREFIX}${seed.hash}`
  const sessions = db
    .query(
      "select count(*) as count from kv, json_each(kv.value, '$.last.blocks') block where kv.key like 'session-cache:%' and json_extract(block.value, '$.own') = ?",
    )
    .get(seed.hash) as { count: number }
  const value = JSON.stringify(encode({ definition: seed.definition, time: now }))
  if (!dryRun)
    db.query(
      "insert into kv (key, value, time_created, time_updated) values (?, ?, ?, ?) on conflict(key) do update set value = excluded.value, time_updated = excluded.time_updated",
    ).run(key, value, now, now)
  console.log(
    `${dryRun ? "would seed" : "seeded"} ${key} (${seed.definition.name}, from ${seed.source}) in ${file}; ` +
      `${sessions.count} session ledger record(s) name it in their last request`,
  )
}
db.close()
