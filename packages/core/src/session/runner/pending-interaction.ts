export * as SessionPendingInteraction from "./pending-interaction.js"

// A question the user has not answered when OpenCode stops (a server restart, a crash or a Location reload) stays
// pending, whether it waited on its form or on its own permission request. The Step leaves its call running instead
// of failing it (`hold`), and the Session's next drain asks the same question again under the same call (`make`), so
// the answer completes the call the model made. Forms live in memory and are lost with their Location, so asking again
// is the only way to show the question once more.
//
// A call waiting on a permission request is not run again: a tool may act before it asks (image generation saves the
// image it already paid for; a Code Mode program asks from the middle of its work), so running it from the start could
// repeat that work. Such a call fails with a message that tells the model to call the tool again, which asks again.

import { isReadonlyArrayNonEmpty } from "effect/Array"
import { and, desc, eq } from "drizzle-orm"
import { Cause, Effect, Exit } from "effect"
import type { ToolCall } from "@opencode/ai/effect"
import { Bus } from "../../bus.js"
import { Database } from "../../database/database.js"
import { LocationLifecycle } from "../../location-lifecycle.js"
import { Permission } from "../../permission.js"
import { Tool } from "../../tool.js"
import { ToolOutput } from "../../tool-output.js"
import { QuestionTool } from "../../tool/plugin/question.js"
import { ToolUserStop } from "../../tool/user-stop.js"
import { SessionContext } from "../context.js"
import { SessionEvent } from "../event.js"
import { SessionHistory } from "../history.js"
import { SessionMessage } from "../message.js"
import { SessionSchema } from "../schema.js"
import { SessionMessageTable } from "../sql.js"
import { toSessionError } from "../to-session-error.js"

/** How a call that waited on a permission request fails when its Location closes before the user replies. */
export const UNANSWERED_PERMISSION =
  "The permission request for this call was not answered: OpenCode restarted or reloaded before the user replied, so the call stopped at the request. Call the tool again if you still need it; the user will be asked again."

type Interruption = "user" | "shutdown" | undefined

/**
 * Whether EXIT ended a question call only because OpenCode stopped: its Location closed, which cancels every form and
 * rejects every permission request, or a shutdown interrupted it. A user's stop or dismissal settles the call as before.
 */
const stoppedByOpenCode = (exit: Exit.Exit<unknown, unknown>, interruption: Interruption, closed: boolean) => {
  if (Exit.isSuccess(exit) || interruption === "user") return false
  if (Cause.hasInterrupts(exit.cause)) return closed || interruption === "shutdown"
  return (
    closed &&
    exit.cause.reasons.some(
      (reason) =>
        Cause.isFailReason(reason) &&
        (reason.error instanceof QuestionTool.CancelledError || reason.error instanceof Permission.DeclinedError),
    )
  )
}

/**
 * The question calls of a Step that OpenCode stopped before the user answered them. PUBLISHER treats each as settled,
 * so the Step neither fails it nor counts it as a decline, and the call stays running for the next drain to ask again.
 */
export const hold = (
  publisher: { readonly hold: (id: string) => void },
  runs: ReadonlyArray<{ readonly call: ToolCall }>,
  exits: ReadonlyArray<Exit.Exit<unknown, unknown>>,
  input: { readonly isLocationClosed: () => boolean; readonly interruption?: () => Interruption },
): ReadonlySet<string> => {
  const held = new Set(
    runs.flatMap((run, index) =>
      run.call.name === QuestionTool.name &&
      stoppedByOpenCode(exits[index], input.interruption?.(), input.isLocationClosed())
        ? [run.call.id]
        : [],
    ),
  )
  held.forEach(publisher.hold)
  return held
}

/** Asks again, at the start of a drain, the questions the Session's last Step left pending. */
export const make = Effect.gen(function* () {
  const db = (yield* Database.Service).db
  const bus = yield* Bus.Service
  const context = yield* SessionContext.Service
  const lifecycle = yield* LocationLifecycle.Service
  const toolOutput = yield* ToolOutput.Service

  /**
   * Runs the question tool again for each pending call of the last assistant message and settles the call with what
   * the user does. A dismissal ends the turn, as in a Step. Returns true when the Location closed before the user
   * answered: the calls stay pending, and the caller hands the drain to the next Location.
   */
  const ask = Effect.fn("SessionPendingInteraction.ask")(function* (input: {
    readonly sessionID: SessionSchema.ID
    readonly interruption?: () => Interruption
    readonly stopReason?: (reason: "user") => Effect.Effect<void>
  }) {
    const message = yield* lastAssistant(input.sessionID)
    const calls = (message?.content ?? []).filter(
      (part): part is SessionMessage.AssistantTool & { readonly state: SessionMessage.ToolStateRunning } =>
        part.type === "tool" && part.name === QuestionTool.name && part.state.status === "running",
    )
    if (!message || calls.length === 0) return false
    const selected = yield* context.select(input.sessionID, { agent: message.agent })

    const settle = Effect.fnUntraced(function* (
      part: (typeof calls)[number],
      exit: Exit.Exit<Tool.NormalizedResult, Tool.Error | ToolUserStop.Error>,
    ) {
      const base = { sessionID: input.sessionID, assistantMessageID: message.id, id: part.id }
      const executed = part.executed === true
      if (stoppedByOpenCode(exit, input.interruption?.(), lifecycle.isClosed())) return "held" as const
      if (Exit.isSuccess(exit)) {
        const result = yield* toolOutput.truncate(exit.value)
        const content = result.content
        if (!isReadonlyArrayNonEmpty(content))
          return yield* Effect.die(new Error(`Tool execution has no content: ${part.id}`))
        yield* bus.publish(SessionEvent.Tool.Success, {
          ...base,
          content,
          ...(result.metadata === undefined ? {} : { metadata: result.metadata }),
          executed,
        })
        return "answered" as const
      }
      const stop = exit.cause.reasons.flatMap((reason) =>
        Cause.isFailReason(reason) &&
        (reason.error instanceof QuestionTool.CancelledError || reason.error instanceof Permission.DeclinedError)
          ? [reason.error]
          : [],
      )[0]
      if (stop) {
        yield* bus.publish(SessionEvent.Tool.Failed, {
          ...base,
          error: {
            type: "aborted",
            message: stop instanceof QuestionTool.CancelledError ? stop.message : "The user declined this tool call",
          },
          executed,
        })
        return "declined" as const
      }
      const failure = exit.cause.reasons.flatMap((reason) =>
        Cause.isFailReason(reason) && reason.error instanceof Tool.Error ? [reason.error] : [],
      )[0]
      const error = Cause.hasInterruptsOnly(exit.cause)
        ? { type: "aborted", message: "Tool execution interrupted" }
        : yield* toolOutput.truncateError(toSessionError(failure ?? Cause.squash(exit.cause)))
      yield* bus.publish(SessionEvent.Tool.Failed, { ...base, error, executed })
      return "failed" as const
    })

    // Each call settles even when the drain is interrupted while the user has not answered yet.
    const outcomes = yield* Effect.forEach(
      calls,
      (part) =>
        Effect.uninterruptibleMask((restore) =>
          restore(
            selected.tools
              .execute({
                sessionID: input.sessionID,
                agent: message.agent,
                messageID: message.id,
                call: { type: "tool-call", id: part.id, name: part.name, input: part.state.input },
              })
              .pipe(Effect.catchCauseFilter(ToolUserStop.fromCause, (stop) => Effect.fail(stop))),
          ).pipe(
            Effect.exit,
            Effect.flatMap((exit) => settle(part, exit)),
          ),
        ),
      { concurrency: "unbounded" },
    )
    if (outcomes.includes("held")) return true
    if (outcomes.includes("declined")) {
      if (input.stopReason) yield* input.stopReason("user")
      return yield* Effect.interrupt
    }
    return false
  })

  const lastAssistant = Effect.fnUntraced(function* (sessionID: SessionSchema.ID) {
    const row = yield* db
      .select()
      .from(SessionMessageTable)
      .where(and(eq(SessionMessageTable.session_id, sessionID), eq(SessionMessageTable.type, "assistant")))
      .orderBy(desc(SessionMessageTable.seq))
      .limit(1)
      .get()
      .pipe(Effect.orDie)
    if (!row) return undefined
    const message = yield* SessionHistory.loadMessageRow(db, row).pipe(Effect.orDie)
    return message.type === "assistant" ? message : undefined
  })

  return { ask }
})
