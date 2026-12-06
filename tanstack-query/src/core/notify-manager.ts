/**
 * Batches notifications.
 *
 * One action often triggers many notifications: `invalidateQueries` may
 * update twenty queries, each with several observers. Telling the UI layer
 * about each one separately would cause twenty rounds of re-rendering.
 *
 * Inside `batch()`, functions passed to `schedule()` are queued; when the
 * outermost batch ends, the queue is flushed in one go, on a later tick.
 * Adapters wrap their "please re-render" callback with `batchCalls`, so all
 * the re-renders caused by one action land together.
 */

type Callback = () => void

let queue: Callback[] = []
let transactions = 0
let scheduleFn: (callback: Callback) => void = (callback) => setTimeout(callback, 0)

function flush(): void {
  const callbacks = queue
  queue = []
  if (callbacks.length > 0) {
    scheduleFn(() => callbacks.forEach((callback) => callback()))
  }
}

export const notifyManager = {
  /** Runs `fn`; anything scheduled meanwhile is flushed when the outermost batch ends. */
  batch<T>(fn: () => T): T {
    transactions++
    try {
      return fn()
    } finally {
      transactions--
      if (transactions === 0) flush()
    }
  },

  schedule(callback: Callback): void {
    if (transactions > 0) queue.push(callback)
    else scheduleFn(callback)
  },

  /** Wraps a function so every call goes through `schedule`. */
  batchCalls<TArgs extends unknown[]>(fn: (...args: TArgs) => void): (...args: TArgs) => void {
    return (...args) => notifyManager.schedule(() => fn(...args))
  },

  /** Replaces the default `setTimeout(fn, 0)` (e.g. to run synchronously in tests). */
  setScheduler(fn: (callback: Callback) => void): void {
    scheduleFn = fn
  },
}
