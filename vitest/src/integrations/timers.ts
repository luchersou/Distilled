/**
 * Fake timers: a clock that moves only when the test says so.
 *
 *   vi.useFakeTimers()
 *   setTimeout(save, 1000)       // recorded, nothing runs
 *   vi.advanceTimersByTime(999)  // nothing yet
 *   vi.advanceTimersByTime(1)    // save() runs, synchronously
 *
 * `useFakeTimers` swaps the globals (setTimeout, setInterval, setImmediate,
 * their clear functions, and Date) for versions that write into a list of
 * timers with the time each is due. Advancing the clock pops the due timers
 * in order of time, then of creation, and runs them; an interval puts itself
 * back in the list. Vitest delegates all this to @sinonjs/fake-timers; this
 * is a small version of the same idea.
 */
import { nextMacrotask } from '../utils/safe-timers.ts'

interface Timer {
  id: number
  callAt: number
  callback: (...args: unknown[]) => void
  args: unknown[]
  /** For setInterval: the period, to schedule the next call. */
  interval?: number
}

const faked = ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'setImmediate', 'clearImmediate', 'Date'] as const

/** What `setTimeout` returns in Node: an object with ref/unref, that also converts to its id. */
function handle(id: number) {
  return {
    id,
    ref() {
      return this
    },
    unref() {
      return this
    },
    hasRef: () => true,
    [Symbol.toPrimitive]: () => id,
  }
}

const idOf = (timer: unknown): number => (typeof timer === 'object' && timer !== null ? (timer as { id: number }).id : Number(timer))

export class FakeTimers {
  now = 0
  loopLimit = 10_000
  private timers = new Map<number, Timer>()
  private nextId = 1
  private originals: Partial<Record<(typeof faked)[number], unknown>> | undefined

  isFake(): boolean {
    return this.originals !== undefined
  }

  install(options: { now?: number | Date; loopLimit?: number } = {}): void {
    if (this.originals) return
    this.now = options.now === undefined ? Date.now() : Number(options.now)
    if (options.loopLimit) this.loopLimit = options.loopLimit
    const g = globalThis as any
    this.originals = Object.fromEntries(faked.map((name) => [name, g[name]]))
    g.setTimeout = (callback: Timer['callback'], delay = 0, ...args: unknown[]) => handle(this.add(callback, delay, args))
    g.setInterval = (callback: Timer['callback'], delay = 0, ...args: unknown[]) => handle(this.add(callback, delay, args, true))
    g.setImmediate = (callback: Timer['callback'], ...args: unknown[]) => handle(this.add(callback, 0, args))
    g.clearTimeout = g.clearInterval = g.clearImmediate = (timer: unknown) => void this.timers.delete(idOf(timer))
    g.Date = this.createDate(this.originals.Date as DateConstructor)
  }

  uninstall(): void {
    if (!this.originals) return
    Object.assign(globalThis, this.originals)
    this.originals = undefined
    this.timers.clear()
  }

  /** `Date` that reads the fake clock; `new Date(2020, 0, 1)` still means that date. */
  private createDate(RealDate: DateConstructor): DateConstructor {
    const clock = this
    function ClockDate(this: unknown, ...args: unknown[]) {
      if (!new.target) return new RealDate(clock.now).toString()
      return args.length === 0 ? new RealDate(clock.now) : new (RealDate as any)(...args)
    }
    ClockDate.prototype = RealDate.prototype
    ClockDate.now = () => clock.now
    ClockDate.parse = RealDate.parse
    ClockDate.UTC = RealDate.UTC
    return ClockDate as unknown as DateConstructor
  }

  private add(callback: Timer['callback'], delay: number, args: unknown[], repeat = false): number {
    const id = this.nextId++
    const ms = Math.max(0, Number(delay) || 0)
    this.timers.set(id, { id, callAt: this.now + ms, callback, args, ...(repeat ? { interval: Math.max(1, ms) } : {}) })
    return id
  }

  /** The timer due first, no later than `limit`; ties go to the one created first. */
  private first(limit = Infinity): Timer | undefined {
    let first: Timer | undefined
    for (const timer of this.timers.values())
      if (timer.callAt <= limit && (!first || timer.callAt < first.callAt || (timer.callAt === first.callAt && timer.id < first.id))) first = timer
    return first
  }

  private fire(timer: Timer): void {
    this.now = Math.max(this.now, timer.callAt)
    if (timer.interval) timer.callAt += timer.interval
    else this.timers.delete(timer.id)
    timer.callback(...timer.args)
  }

  /** `vi.advanceTimersByTime(ms)`: every timer due in the next `ms` runs, in order. */
  tick(ms: number): void {
    const target = this.now + ms
    for (let timer = this.first(target); timer; timer = this.first(target)) this.fire(timer)
    this.now = target
  }

  /** The same, but between two timers the promises they started get to settle. */
  async tickAsync(ms: number): Promise<void> {
    const target = this.now + ms
    await nextMacrotask()
    for (let timer = this.first(target); timer; timer = this.first(target)) {
      this.fire(timer)
      await nextMacrotask()
    }
    this.now = target
  }

  /** `vi.advanceTimersToNextTimer()`: jump to the next due time and run that timer. */
  next(): void {
    const timer = this.first()
    if (timer) this.fire(timer)
  }

  /** `vi.runAllTimers()`: until no timer is left. Timers that keep creating timers never end, hence the limit. */
  runAll(): void {
    for (let i = 0; i < this.loopLimit; i++) {
      const timer = this.first()
      if (!timer) return
      this.fire(timer)
    }
    throw new Error(`Aborting after running ${this.loopLimit} timers, assuming an infinite loop!`)
  }

  async runAllAsync(): Promise<void> {
    for (let i = 0; i < this.loopLimit; i++) {
      await nextMacrotask()
      const timer = this.first()
      if (!timer) return
      this.fire(timer)
    }
    throw new Error(`Aborting after running ${this.loopLimit} timers, assuming an infinite loop!`)
  }

  /**
   * `vi.runOnlyPendingTimers()`: advance to the time of the last timer pending
   * now. Timers created meanwhile run only if they fall before it (sinon's `runToLast`).
   */
  runToLast(): void {
    let last = this.now
    for (const timer of this.timers.values()) last = Math.max(last, timer.callAt)
    this.tick(last - this.now)
  }

  countTimers(): number {
    return this.timers.size
  }

  clearAll(): void {
    this.timers.clear()
  }

  setSystemTime(time: number | Date): void {
    this.now = Number(time)
  }
}
