export * as SessionQuestionWait from "./question-wait.js"

// A session whose only open work is the user's answer to a question loses nothing when OpenCode stops: the Step leaves
// the question call running, and the next service asks the question again under the same call
// (`SessionPendingInteraction`). `GET /api/session/active` marks such a session, so that a client which restarts the
// service once no turn runs does not wait for the user.
//
// A session waits only on questions when the response of its latest Step has ended, and every tool call that Step
// left open is a question call whose form is pending, with at least one such call. Each fact comes from its owner: the
// projected messages hold the response's end and the open calls, and the session's Location holds its forms. Nothing
// else of the session can run then: compaction, inbox delivery and retry waits happen between Steps, when no call of
// the latest Step is open. Any other open call is work. A call waiting on a permission request is not run again after a
// restart, so it is work too.

import { and, desc, eq, sql } from "drizzle-orm"
import { Cause, Context, Duration, Effect, Layer, Option, Schema } from "effect"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Database } from "../database/database.js"
import { Form } from "../form.js"
import { Instance } from "../instance/service.js"
import { QuestionTool } from "../tool/plugin/question.js"
import type { SessionSchema } from "./schema.js"
import { SessionMessageTable, SessionPartTable } from "./sql.js"
import { SessionStore } from "./store.js"

export interface Interface {
  /** The sessions among SESSIONIDS whose only open work is waiting for the user's answer to a question. */
  readonly waiting: (sessionIDs: Iterable<SessionSchema.ID>) => Effect.Effect<ReadonlySet<SessionSchema.ID>>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionQuestionWait") {}

// Clients poll the active sessions with a short timeout, so a Location still booting, which has asked nothing yet,
// must not hold the answer.
const FORMS_TIMEOUT = Duration.seconds(1)

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const store = yield* SessionStore.Service
    const instances = yield* Instance.Service

    // A failed check counts the session as working, which only delays a restart.
    const waits = Effect.fnUntraced(function* (sessionID: SessionSchema.ID) {
      const session = yield* store.get(sessionID)
      if (!session || (instances.live && !(yield* instances.live(session)))) return false
      return yield* waitsOnQuestion(db, sessionID).pipe(
        instances.provide(session),
        Effect.timeoutOption(FORMS_TIMEOUT),
        Effect.map(Option.getOrElse(() => false)),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("Failed to check whether a session only waits on a question", cause).pipe(
                Effect.annotateLogs({ sessionID }),
                Effect.as(false),
              ),
        ),
      )
    })

    return Service.of({
      waiting: Effect.fn("SessionQuestionWait.waiting")(function* (sessionIDs: Iterable<SessionSchema.ID>) {
        return new Set(yield* Effect.filter(sessionIDs, waits, { concurrency: "unbounded" }))
      }),
    })
  }),
)

export const node = makeGlobalNode({
  service: Service,
  layer,
  deps: [Database.node, SessionStore.node, Instance.node],
})

/** The tool call a question form asks for, as the question tool records it in the form's metadata. */
const FormTool = Schema.Struct({ messageID: Schema.String, id: Schema.String })

/** Whether the session's only open work is waiting for the user's answer to a question. Runs in its Location. */
export const waitsOnQuestion = Effect.fnUntraced(function* (db: Database.Interface["db"], sessionID: SessionSchema.ID) {
  const message = yield* db
    .select({
      id: SessionMessageTable.id,
      streamed: sql<number | null>`json_extract(${SessionMessageTable.data}, '$.time.streamed')`,
    })
    .from(SessionMessageTable)
    .where(and(eq(SessionMessageTable.session_id, sessionID), eq(SessionMessageTable.type, "assistant")))
    .orderBy(desc(SessionMessageTable.seq))
    .limit(1)
    .get()
    .pipe(Effect.orDie)
  if (!message || message.streamed === null) return false
  const calls = yield* db
    .select({
      id: SessionPartTable.call_id,
      name: sql<string | null>`json_extract(${SessionPartTable.data}, '$.name')`,
      status: sql<string | null>`json_extract(${SessionPartTable.data}, '$.state.status')`,
    })
    .from(SessionPartTable)
    .where(
      and(
        eq(SessionPartTable.message_id, message.id),
        eq(SessionPartTable.type, "tool"),
        sql`json_extract(${SessionPartTable.data}, '$.state.status') in ('streaming', 'running')`,
      ),
    )
    .all()
    .pipe(Effect.orDie)
  if (calls.length === 0 || calls.some((call) => call.name !== QuestionTool.name || call.status !== "running"))
    return false
  const forms = yield* Form.Service
  const asked = (yield* forms.list({ sessionID })).flatMap((form) => {
    if (form.metadata?.kind !== "question") return []
    const tool = Schema.decodeUnknownOption(FormTool)(form.metadata.tool)
    return Option.isSome(tool) && tool.value.messageID === message.id ? [tool.value.id] : []
  })
  return calls.every((call) => call.id !== null && asked.includes(call.id))
})
