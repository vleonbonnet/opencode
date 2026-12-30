export * as ToolUserStop from "./user-stop.js"

import { ToolFailure } from "@opencode/ai/effect"
import { Tool } from "@opencode/schema/tool"
import { Cause, Predicate, Result } from "effect"
import { Permission } from "../permission.js"
import type { QuestionTool } from "./plugin/question.js"

/** A user's stop: a declined permission request or a dismissed question. It ends a Code Mode program. */
export type Error = Permission.DeclinedError | QuestionTool.CancelledError

/** What ends a model's tool call without a result: a user's stop, or a permission request its Location's close cut. */
export type Interaction = Error | Permission.CancelledError

// By tag: the question plugin imports Session, which reaches tool.ts, so importing its error here makes a cycle.
const isStop = (value: unknown): value is Error =>
  value instanceof Permission.DeclinedError || Predicate.isTagged(value, "QuestionTool.CancelledError")

/** The user's stop in CAUSE. Promise adapters attach it to a Tool.Error, which a Code Mode call wraps in a ToolFailure. */
export const fromCause = <E>(cause: Cause.Cause<E>): Result.Result<Error, Cause.Cause<E>> => find(cause, isStop)

/** The user's stop or the cut permission request in CAUSE, for the call the model made. */
export const interactionFromCause = <E>(cause: Cause.Cause<E>): Result.Result<Interaction, Cause.Cause<E>> =>
  find(cause, (value): value is Interaction => isStop(value) || value instanceof Permission.CancelledError)

// Effect tools leave a stop as a defect.
const find = <A, E>(cause: Cause.Cause<E>, is: (value: unknown) => value is A): Result.Result<A, Cause.Cause<E>> => {
  const found = cause.reasons
    .map((reason) => {
      if (Cause.isDieReason(reason)) return reason.defect
      if (Cause.isFailReason(reason)) return unwrap(reason.error)
    })
    .find(is)
  return found === undefined ? Result.fail(cause) : Result.succeed(found)
}

const unwrap = (error: unknown): unknown =>
  error instanceof Tool.Error || error instanceof ToolFailure ? unwrap(error.error) : error
