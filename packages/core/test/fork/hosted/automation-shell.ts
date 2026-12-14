import { expect } from "bun:test"
import path from "path"
import { asc, eq } from "drizzle-orm"
import { Clock, Effect, Fiber, Schedule } from "effect"
import { Agent } from "@opencode/core/agent"
import { Automation } from "@opencode/core/automation"
import { AutomationRunTable } from "@opencode/core/automation/run.sql"
import { AutomationTable } from "@opencode/core/automation/sql"
import { Database } from "@opencode/core/database/database"
import { Instance } from "@opencode/core/instance/service"
import { Permission } from "@opencode/core/permission"
import { Session } from "@opencode/core/session"
import { SessionMessage } from "@opencode/core/session/message"
import { AbsolutePath } from "@opencode/schema/schema"
import { Tool } from "@opencode/schema/tool"
import { tmpdirScoped } from "../../fixture/tmpdir"

// The upstream layers provide what these effects need. Their service types are local to the upstream file, so the
// hand-off leaves the requirements unchecked, and a missing service fails the test when it runs.
// oxlint-disable-next-line typescript-eslint/no-explicit-any
type Provided = any

/** The shell automation harness of the upstream tests, which host these. */
export interface Harness {
  readonly it: { readonly live: (name: string, body: () => Effect.Effect<unknown, unknown, Provided>) => void }
}

export const forkTests = ({ it }: Harness) => {
  it.live("records a command's run as it starts, and ends it with its exit and output", () =>
    Effect.gen(function* () {
      const directory = AbsolutePath.make((yield* tmpdirScoped()).path)
      yield* Effect.promise(() =>
        Bun.write(path.join(directory, "opencode.json"), JSON.stringify({ permission: { shell: "ask" } })),
      )
      const session = yield* Session.Service.use((sessions) => sessions.create({ location: { directory } }))
      const automations = yield* Automation.Service
      const { db } = yield* Database.Service
      const instances = yield* Instance.Service
      const invocation = Permission.invocation({
        sessionID: session.id,
        agent: Agent.defaultID,
        messageID: SessionMessage.ID.make("msg_automation_shell"),
        id: Tool.CallID.make("automation_create"),
      })
      const run = (command: string) =>
        Effect.gen(function* () {
          // Approved once, as the user would at the creating Session.
          const create = yield* automations
            .create(
              {
                name: command,
                sessionID: session.id,
                trigger: { type: "every", every: "1 hour" },
                action: { type: "shell", command },
              },
              invocation,
            )
            .pipe(Effect.forkChild)
          yield* Effect.gen(function* () {
            const permission = yield* Permission.Service
            const asks = yield* permission
              .forSession(session.id)
              .pipe(
                Effect.repeat({ until: (asks) => asks.length > 0, schedule: Schedule.spaced("10 millis") }),
                Effect.timeout("10 seconds"),
              )
            for (const ask of asks) yield* permission.reply({ requestID: ask.id, reply: "once" })
          }).pipe(instances.provide(session))
          const created = yield* Fiber.join(create)
          yield* db
            .update(AutomationTable)
            .set({ next_due_at: yield* Clock.currentTimeMillis })
            .where(eq(AutomationTable.id, created.id))
            .run()
          yield* automations.tick
          return yield* db
            .select()
            .from(AutomationRunTable)
            .where(eq(AutomationRunTable.automation_id, created.id))
            .orderBy(asc(AutomationRunTable.time_started))
            .all()
            .pipe(
              Effect.repeat({
                until: (rows) => rows.length > 0 && rows.every((row) => row.time_ended !== null),
                schedule: Schedule.spaced("10 millis"),
              }),
              Effect.timeout("10 seconds"),
            )
        })
      expect(yield* run("echo automation-output; exit 7")).toMatchObject([
        {
          run: 1,
          action_type: "shell",
          outcome: "failed",
          output: expect.stringMatching(/^Exit code: 7\s+automation-output/),
          session_id: null,
          state_changed: null,
        },
      ])
      // A command that exits well keeps the outcome its start recorded.
      expect(yield* run("echo fine")).toMatchObject([
        { run: 1, outcome: "fired", output: expect.stringMatching(/^Exit code: 0\s+fine/) },
      ])
    }),
  )
}
