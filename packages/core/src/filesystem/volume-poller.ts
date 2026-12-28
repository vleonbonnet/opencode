import { Volume } from "@opencode/util/volume"

/**
 * One timer that asks about each added target every INTERVAL, and hands the answer to that target's listeners.
 *
 * Each volume is asked about one target at a time, apart from the other volumes. A network volume that is slow to answer
 * then holds one thread of the pool, and delays neither the main thread nor the answers about local files.
 */
export function volumePoller<A>(ask: (target: string) => Promise<A>, interval: number) {
  const listeners = new Map<string, Set<(answer: A) => void>>()
  const volumes = new Map<string, string>()
  const asking = new Set<string>()
  const timer: { current?: ReturnType<typeof setInterval> } = {}

  const askEach = async (volume: string, targets: readonly string[]) => {
    asking.add(volume)
    for (const target of targets) {
      // A listener added while the volume answers may be about something created since.
      const present = Array.from(listeners.get(target) ?? [])
      if (present.length === 0) continue
      const answer = await ask(target)
      present.filter((listener) => listeners.get(target)?.has(listener)).forEach((listener) => listener(answer))
    }
    asking.delete(volume)
  }

  const sweep = () =>
    Map.groupBy(listeners.keys(), (target) => volumes.get(target) ?? "").forEach((targets, volume) => {
      if (!asking.has(volume)) void askEach(volume, targets)
    })

  return {
    /** Hand LISTENER every answer about TARGET; return what stops that. */
    add(target: string, listener: (answer: A) => void) {
      listeners.set(target, (listeners.get(target) ?? new Set()).add(listener))
      if (!volumes.has(target)) volumes.set(target, Volume.of(target))
      timer.current ??= setInterval(sweep, interval)
      timer.current.unref?.()
      return () => {
        listeners.get(target)?.delete(listener)
        if (listeners.get(target)?.size === 0) {
          listeners.delete(target)
          volumes.delete(target)
        }
        if (listeners.size > 0 || timer.current === undefined) return
        clearInterval(timer.current)
        timer.current = undefined
      }
    },
    sweep,
    targets: () => Array.from(listeners.keys()),
  }
}
