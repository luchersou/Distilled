/**
 * `vi`: the utility belt. Spies, fake timers, globals, waiting.
 * (Module mocking, `vi.mock`, is not part of this model: see the README.)
 */
import { fn, isMockFunction, mocks, spyOn } from '../spy/index.ts'
import { getSafeTimers } from '../utils/safe-timers.ts'
import { FakeTimers } from './timers.ts'

const clock = new FakeTimers()
const stubbedGlobals = new Map<PropertyKey, PropertyDescriptor | undefined>()

function timers(): FakeTimers {
  if (!clock.isFake()) throw new Error('Timers are not mocked. Try calling "vi.useFakeTimers()" first.')
  return clock
}

export const vi = {
  fn,
  spyOn,
  isMockFunction,
  /** Every spy forgets its calls. */
  clearAllMocks() {
    for (const mock of mocks) mock.mockClear()
    return vi
  },
  /** Every spy forgets its calls and implementations. */
  resetAllMocks() {
    for (const mock of mocks) mock.mockReset()
    return vi
  },
  /** Every `spyOn` puts the original method back. */
  restoreAllMocks() {
    for (const mock of mocks) mock.mockRestore()
    return vi
  },

  useFakeTimers(options?: { now?: number | Date; loopLimit?: number }) {
    clock.install(options)
    return vi
  },
  useRealTimers() {
    clock.uninstall()
    return vi
  },
  isFakeTimers: () => clock.isFake(),
  advanceTimersByTime(ms: number) {
    timers().tick(ms)
    return vi
  },
  async advanceTimersByTimeAsync(ms: number) {
    await timers().tickAsync(ms)
    return vi
  },
  advanceTimersToNextTimer() {
    timers().next()
    return vi
  },
  runAllTimers() {
    timers().runAll()
    return vi
  },
  async runAllTimersAsync() {
    await timers().runAllAsync()
    return vi
  },
  runOnlyPendingTimers() {
    timers().runToLast()
    return vi
  },
  getTimerCount: () => timers().countTimers(),
  clearAllTimers() {
    timers().clearAll()
    return vi
  },
  setSystemTime(time: number | Date) {
    timers().setSystemTime(time)
    return vi
  },
  getRealSystemTime: () => getSafeTimers().DateNow(),

  /** `globalThis[name] = value`, undone by `unstubAllGlobals`. */
  stubGlobal(name: PropertyKey, value: unknown) {
    if (!stubbedGlobals.has(name)) stubbedGlobals.set(name, Object.getOwnPropertyDescriptor(globalThis, name))
    Object.defineProperty(globalThis, name, { value, writable: true, configurable: true, enumerable: true })
    return vi
  },
  unstubAllGlobals() {
    for (const [name, descriptor] of stubbedGlobals) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else delete (globalThis as any)[name]
    }
    stubbedGlobals.clear()
    return vi
  },

  /** Calls `callback` until it stops throwing, or rejects after `timeout`. Real timers, even when faked. */
  waitFor<T>(callback: () => T | Promise<T>, options: { timeout?: number; interval?: number } = {}): Promise<T> {
    const { timeout = 1000, interval = 50 } = options
    const { setTimeout, DateNow } = getSafeTimers()
    const start = DateNow()
    return new Promise((resolve, reject) => {
      const attempt = async () => {
        try {
          resolve(await callback())
        } catch (error) {
          if (DateNow() - start >= timeout) reject(error)
          else setTimeout(attempt, interval)
        }
      }
      void attempt()
    })
  },
}
