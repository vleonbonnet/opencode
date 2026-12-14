export * as CodeModeStop from "./stop.js"

import { Cause, Context, Effect, Option } from "effect"
import { Permission } from "../permission.js"

/**
 * How a Code Mode run takes a plain rejection of a permission request that a host function asks, such as `fetch`, or
 * the same request rejected because its Location closed: as a nested tool call's, the run records it and interrupts
 * the program, whose JavaScript cannot catch it, and the execute call ends with it. Without a run, it stays the defect
 * it was.
 */
export class Service extends Context.Service<Service, (stop: Permission.DeclinedError) => Effect.Effect<never>>()(
  "@opencode/CodeModeStop",
) {}

/** EFFECT, a host function's work, handing the run a plain rejection it meets. */
export const handOn = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.catchCause((cause) => {
      const stop = cause.reasons
        .filter(Cause.isDieReason)
        .map((reason) => reason.defect)
        .find((defect) => defect instanceof Permission.DeclinedError)
      if (stop === undefined) return Effect.failCause(cause)
      return Effect.flatMap(Effect.serviceOption(Service), (run) =>
        Option.isSome(run) ? run.value(stop) : Effect.failCause(cause),
      )
    }),
  )
