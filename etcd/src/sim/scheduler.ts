// Simulated time. Nothing in the cluster reads the real clock: ticks,
// network delays and request timeouts are events in one queue, run in time
// order. A run is fast, and with the same seed, the same every time.

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

interface Event {
  at: number
  seq: number
  fn: () => void
}

/** Let promise callbacks (code after an `await`) run before the next event. */
const flush = () => new Promise<void>((resolve) => setImmediate(resolve))

export class Scheduler {
  now = 0
  private queue: Event[] = []
  private seq = 0

  /** Run `fn` after `ms` of simulated time. Returns a function that cancels it. */
  schedule(ms: number, fn: () => void): () => void {
    const event: Event = { at: this.now + Math.max(0, ms), seq: this.seq++, fn }
    // Insert in order: by time, then by when it was scheduled.
    let i = this.queue.length
    while (i > 0 && (this.queue[i - 1]!.at > event.at || (this.queue[i - 1]!.at === event.at && this.queue[i - 1]!.seq > event.seq))) i--
    this.queue.splice(i, 0, event)
    return () => {
      const at = this.queue.indexOf(event)
      if (at >= 0) this.queue.splice(at, 1)
    }
  }

  every(ms: number, fn: () => void): () => void {
    let cancel = () => {}
    const loop = () => {
      fn()
      cancel = this.schedule(ms, loop)
    }
    cancel = this.schedule(ms, loop)
    return () => cancel()
  }

  /** Run the next event; false when there is none. */
  private step(until: number): boolean {
    const event = this.queue[0]
    if (!event || event.at > until) return false
    this.queue.shift()
    this.now = event.at
    event.fn()
    return true
  }

  /** Let `ms` of simulated time pass. */
  async advance(ms: number): Promise<void> {
    const until = this.now + ms
    await flush()
    while (this.step(until)) await flush()
    this.now = until
  }

  /** Run until the promise settles; fail if that takes more than `limitMs`. */
  async run<T>(promise: Promise<T>, limitMs = 60_000): Promise<T> {
    let done = false
    const settled = promise.then(
      (value) => ((done = true), value),
      (error) => {
        done = true
        throw error
      },
    )
    settled.catch(() => {})
    const until = this.now + limitMs
    await flush()
    while (!done) {
      if (!this.step(until)) throw new Error(`simulation: not done after ${limitMs}ms of simulated time`)
      await flush()
    }
    return settled
  }

  /** Run until `predicate` is true. */
  async until(predicate: () => boolean, limitMs = 60_000): Promise<void> {
    const until = this.now + limitMs
    await flush()
    while (!predicate()) {
      if (!this.step(until)) throw new Error(`simulation: condition not met after ${limitMs}ms of simulated time`)
      await flush()
    }
  }
}
