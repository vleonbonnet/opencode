import type { Info } from "./service.js"
import type { EnsureTiming } from "./service-timing.js"

/**
 * How many probes in a row the service behind `info` may leave unanswered before ensure() ends it.
 *
 * A running service that is busy, or blocked on a slow volume, answers again by itself, and ending it interrupts every
 * session. So it gets `evictDelay`, while a registration whose process is gone gets three probes.
 */
export function unansweredLimit(info: Info, timing: EnsureTiming) {
  return running(info.pid) ? Math.max(3, Math.ceil(timing.evictDelay / timing.requestTimeout)) : 3
}

function running(pid: number) {
  try {
    return process.kill(pid, 0)
  } catch (error) {
    // The process exists but belongs to another user.
    return error instanceof Error && "code" in error && error.code === "EPERM"
  }
}
