/**
 * A scheduler host with a fake clock and hand-cranked macrotasks.
 *
 * With it a test decides when each slice runs and how much time a render
 * takes, so time slicing and interruption are deterministic:
 *
 *   const scheduler = installMockScheduler()
 *   root.render(<App />)          // nothing happens yet (work is queued)
 *   await flushMicrotasks()       // the root schedules its task in a microtask
 *   scheduler.runSlice()          // one 5 ms slice; components call advanceTime(n) to look slow
 *   await act()                   // run everything: microtasks and slices, until idle
 *
 * React's own tests do the same with `scheduler/unstable_mock` and `act`.
 */
import { setSchedulerHost } from './index.ts'

export interface MockScheduler {
  now(): number
  /** Moves the clock. A component calling this during render "takes" that long. */
  advanceTime(ms: number): void
  /** Whether a host macrotask is waiting. */
  hasPendingWork(): boolean
  /** Runs one host macrotask: one slice of the scheduler's work loop. */
  runSlice(): void
  uninstall(): void
}

let current: MockScheduler | null = null

export function installMockScheduler(): MockScheduler {
  let time = 0
  let pending: (() => void) | null = null
  setSchedulerHost({
    now: () => time,
    requestHostCallback(flush) {
      pending = flush
    },
  })
  current = {
    now: () => time,
    advanceTime(ms) {
      time += ms
    },
    hasPendingWork: () => pending !== null,
    runSlice() {
      const flush = pending
      pending = null
      flush?.()
    },
    uninstall() {
      setSchedulerHost(null)
      current = null
    },
  }
  return current
}

/** Lets queued microtasks (and the microtasks they queue) run. */
export function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

/**
 * Runs `fn`, then everything it caused: microtasks (sync work, root
 * scheduling) and scheduler slices (default and transition renders,
 * passive effects), until nothing is left.
 */
export async function act(fn?: () => unknown): Promise<void> {
  if (current === null) throw new Error('act() needs installMockScheduler() first')
  await fn?.()
  for (let i = 0; i < 10_000; i++) {
    await flushMicrotasks()
    if (!current.hasPendingWork()) return
    current.runSlice()
  }
  throw new Error('act(): work never settled (an infinite update loop?)')
}
