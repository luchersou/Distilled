import { afterEach, describe, expect, it } from 'vitest'
import { createExpect, vi as mvi } from '../src/index.ts'
import { FakeTimers } from '../src/integrations/timers.ts'

const m = createExpect()

describe('vi.fn', () => {
  it('records calls, results, contexts and instances', () => {
    const add = mvi.fn((a: number, b: number) => a + b)
    add(1, 2)
    const obj = { add }
    obj.add(3, 4)
    expect(add.mock.calls).toEqual([
      [1, 2],
      [3, 4],
    ])
    expect(add.mock.results).toEqual([
      { type: 'return', value: 3 },
      { type: 'return', value: 7 },
    ])
    expect(add.mock.contexts[1]).toBe(obj)
    expect(add.mock.lastCall).toEqual([3, 4])

    const Ctor = mvi.fn(function (this: any, name: string) {
      this.name = name
    })
    const made = new (Ctor as any)('x')
    expect(Ctor.mock.instances).toEqual([made])
  })

  it('records throws, and how returned promises settle', async () => {
    const fail = mvi.fn(() => {
      throw new Error('boom')
    })
    expect(() => fail()).toThrow('boom')
    expect(fail.mock.results[0]).toEqual({ type: 'throw', value: new Error('boom') })

    const load = mvi.fn().mockResolvedValueOnce('data').mockRejectedValueOnce(new Error('offline'))
    await load()
    await load().catch(() => {})
    expect(load.mock.settledResults).toEqual([
      { type: 'fulfilled', value: 'data' },
      { type: 'rejected', value: new Error('offline') },
    ])
  })

  it('once implementations come first, then the default', () => {
    const roll = mvi.fn(() => 6).mockReturnValueOnce(1).mockReturnValueOnce(2)
    expect([roll(), roll(), roll()]).toEqual([1, 2, 6])
    roll.mockReturnValue(4)
    expect(roll()).toBe(4)
    expect(roll.withImplementation(() => 0, () => roll())).toBe(0)
    expect(roll()).toBe(4)
  })

  it('clear forgets calls, reset also implementations, back to the original', () => {
    const f = mvi.fn(() => 'original')
    f.mockReturnValue('changed')
    f()
    f.mockClear()
    expect(f.mock.calls).toEqual([])
    expect(f()).toBe('changed')
    f.mockReset()
    expect(f()).toBe('original')
    expect(mvi.fn()()).toBeUndefined()
  })

  it('a global order across spies', () => {
    const a = mvi.fn()
    const b = mvi.fn()
    b()
    a()
    expect(b.mock.invocationCallOrder[0]!).toBeLessThan(a.mock.invocationCallOrder[0]!)
  })

  it('the spy matchers', () => {
    const save = mvi.fn().mockName('save')
    m(save).not.toHaveBeenCalled()
    save({ id: 1 }, 'draft')
    save({ id: 2 }, 'final')
    m(save).toHaveBeenCalledTimes(2)
    m(save).toHaveBeenCalledWith({ id: 1 }, m.any(String))
    m(save).toHaveBeenNthCalledWith(1, { id: 1 }, 'draft')
    m(save).toHaveBeenLastCalledWith({ id: 2 }, 'final')
    expect(() => m(save).toHaveBeenCalledTimes(1)).toThrow('expected "save" to be called 1 times, but got 2 times')
    expect(() => m(save).toHaveBeenCalledWith({ id: 3 })).toThrow('expected "save" to be called with arguments: [ { id: 3 } ]')
    expect(() => m(() => {}).toHaveBeenCalled()).toThrow('is not a spy')
  })
})

describe('vi.spyOn', () => {
  it('wraps a method, calls through, and restores it', () => {
    const calculator = {
      factor: 2,
      double(n: number) {
        return n * this.factor
      },
    }
    const original = calculator.double
    const spy = mvi.spyOn(calculator, 'double')
    expect(calculator.double(4)).toBe(8)
    expect(spy.mock.calls).toEqual([[4]])
    expect(spy.getMockName()).toBe('double')
    spy.mockReturnValue(0)
    expect(calculator.double(4)).toBe(0)
    expect(mvi.spyOn(calculator, 'double')).toBe(spy)
    spy.mockRestore()
    expect(calculator.double).toBe(original)
  })

  it('spies on getters, and on methods from the prototype', () => {
    class Clock {
      get now() {
        return 1
      }
      tick() {
        return 'tick'
      }
    }
    const clock = new Clock()
    const getter = mvi.spyOn(clock, 'now', 'get').mockReturnValue(42)
    expect(clock.now).toBe(42)
    getter.mockRestore()
    expect(clock.now).toBe(1)

    const tick = mvi.spyOn(clock, 'tick')
    clock.tick()
    tick.mockRestore()
    expect(Object.hasOwn(clock, 'tick')).toBe(false)
  })

  it('stubGlobal and unstubAllGlobals', () => {
    mvi.stubGlobal('__answer', 42)
    expect((globalThis as any).__answer).toBe(42)
    mvi.unstubAllGlobals()
    expect('__answer' in globalThis).toBe(false)
  })
})

describe('fake timers', () => {
  afterEach(() => void mvi.useRealTimers())

  it('runs due timers in order of time, then of creation', () => {
    mvi.useFakeTimers()
    const log: string[] = []
    setTimeout(() => log.push('b@20'), 20)
    setTimeout(() => log.push('a@10'), 10)
    setTimeout(() => log.push('c@10'), 10)
    const id = setTimeout(() => log.push('cleared'), 5)
    clearTimeout(id)
    mvi.advanceTimersByTime(15)
    expect(log).toEqual(['a@10', 'c@10'])
    mvi.advanceTimersByTime(5)
    expect(log).toEqual(['a@10', 'c@10', 'b@20'])
    expect(mvi.getTimerCount()).toBe(0)
  })

  it('intervals reschedule themselves; timers created while ticking are due too', () => {
    mvi.useFakeTimers()
    const log: number[] = []
    const interval = setInterval(() => log.push(Date.now()), 100)
    setTimeout(() => setTimeout(() => log.push(-1), 50), 120)
    const start = Date.now()
    mvi.advanceTimersByTime(300)
    // The timeout created at 120 is due at 170: between two ticks of the interval.
    expect(log.map((t) => (t === -1 ? t : t - start))).toEqual([100, -1, 200, 300])
    clearInterval(interval)
  })

  it('Date follows the clock; constructing a given date still works', () => {
    mvi.useFakeTimers({ now: new Date('2030-01-01T00:00:00Z') })
    expect(new Date().toISOString()).toBe('2030-01-01T00:00:00.000Z')
    mvi.advanceTimersByTime(60_000)
    expect(Date.now()).toBe(Date.parse('2030-01-01T00:01:00Z'))
    expect(new Date(0).getTime()).toBe(0)
    expect(new Date() instanceof Date).toBe(true)
    mvi.setSystemTime(new Date('2031-06-01T00:00:00Z'))
    expect(new Date().getUTCFullYear()).toBe(2031)
    expect(mvi.getRealSystemTime()).toBeLessThan(Date.parse('2030-01-01'))
  })

  it('runAllTimers gives up on timers that keep scheduling timers', () => {
    const clock = new FakeTimers()
    clock.install({ loopLimit: 100 })
    try {
      const loop = () => setTimeout(loop, 10)
      loop()
      expect(() => clock.runAll()).toThrow('Aborting after running 100 timers, assuming an infinite loop!')
    } finally {
      clock.uninstall()
    }
  })

  it('runOnlyPendingTimers stops at the last timer pending now; later ones wait', () => {
    mvi.useFakeTimers()
    const log: string[] = []
    setTimeout(() => {
      log.push('first')
      setTimeout(() => log.push('second'), 50)
    }, 10)
    mvi.runOnlyPendingTimers()
    expect(log).toEqual(['first'])
    mvi.runAllTimers()
    expect(log).toEqual(['first', 'second'])
  })

  it('the async variant lets promises settle between timers', async () => {
    mvi.useFakeTimers()
    const log: string[] = []
    setTimeout(async () => {
      await Promise.resolve()
      log.push('after await')
      setTimeout(() => log.push('scheduled after await'), 10)
    }, 10)
    mvi.advanceTimersByTime(20)
    expect(log).toEqual([])
    await mvi.advanceTimersByTimeAsync(20)
    expect(log).toEqual(['after await', 'scheduled after await'])
  })

  it('handles look like Node timers', () => {
    mvi.useFakeTimers()
    const handle: any = setTimeout(() => {}, 10)
    expect(handle.unref()).toBe(handle)
    expect(Number(handle)).toBeGreaterThan(0)
    clearTimeout(Number(handle))
    expect(mvi.getTimerCount()).toBe(0)
    expect(() => mvi.useRealTimers().advanceTimersByTime(1)).toThrow('Timers are not mocked')
  })

  it('waitFor retries until the callback passes', async () => {
    let calls = 0
    const value = await mvi.waitFor(
      () => {
        if (++calls < 3) throw new Error('not yet')
        return 'ready'
      },
      { interval: 5 },
    )
    expect(value).toBe('ready')
    await expect(mvi.waitFor(() => Promise.reject(new Error('never')), { timeout: 20, interval: 5 })).rejects.toThrow('never')
  })
})
