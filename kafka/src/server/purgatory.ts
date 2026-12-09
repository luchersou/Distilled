/**
 * The purgatory: requests that cannot be answered yet.
 *
 * Kafka has two kinds of waiting request on its hot path. A produce with
 * acks=all waits until the followers have the data (the high watermark
 * passes it). A fetch with nothing to return waits, up to
 * `fetch.max.wait.ms`, for data to arrive: this long poll is why idle
 * consumers and followers do not spin. Kafka parks both in a
 * `DelayedOperationPurgatory` and re-checks them when something they wait
 * on changes: an append, a follower's fetch, a high watermark move.
 */
interface Waiter {
  readonly check: () => boolean
  readonly done: (satisfied: boolean) => void
}

export class Purgatory {
  readonly #waiting = new Set<Waiter>()

  /** Resolves `true` once `check()` holds, or `false` after `timeoutMs` (or on `abortAll`). */
  wait(check: () => boolean, timeoutMs: number): Promise<boolean> {
    if (check()) return Promise.resolve(true)
    if (timeoutMs <= 0) return Promise.resolve(false)
    return new Promise((resolve) => {
      const waiter: Waiter = {
        check,
        done: (satisfied) => {
          clearTimeout(timer)
          this.#waiting.delete(waiter)
          resolve(satisfied)
        },
      }
      const timer = setTimeout(() => waiter.done(false), timeoutMs)
      this.#waiting.add(waiter)
    })
  }

  /** Called after anything that could complete a waiting request. */
  checkAll(): void {
    for (const waiter of [...this.#waiting]) if (waiter.check()) waiter.done(true)
  }

  abortAll(): void {
    for (const waiter of [...this.#waiting]) waiter.done(false)
  }

  get size(): number {
    return this.#waiting.size
  }
}
