export * as ToolUserStop from "./user-stop.js"

import { Tool } from "@opencode/schema/tool"
import { Cause, Predicate, Result } from "effect"
import { Permission } from "../permission.js"
import type { QuestionTool } from "./plugin/question.js"

export type Error = Permission.DeclinedError | QuestionTool.CancelledError

// Promise adapters attach the original stop to Tool.Error, which a Code Mode call wraps in another Tool.Error; Effect
// tools leave it as a defect.
export function fromCause<E>(cause: Cause.Cause<E>): Result.Result<Error, Cause.Cause<E>> {
  const stop = cause.reasons
    .map((reason) => {
      if (Cause.isDieReason(reason)) return reason.defect
      if (Cause.isFailReason(reason)) return unwrap(reason.error)
    })
    .find(
      // By tag: the question plugin imports Session, which reaches tool.ts, so importing its error here makes a cycle.
      (value): value is Error =>
        value instanceof Permission.DeclinedError || Predicate.isTagged(value, "QuestionTool.CancelledError"),
    )
  return stop ? Result.succeed(stop) : Result.fail(cause)
}

const unwrap = (error: unknown): unknown => (error instanceof Tool.Error ? unwrap(error.error) : error)
