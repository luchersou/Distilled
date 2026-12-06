import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CancelledError, Retryer } from '../src/core/retryer.ts'

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

describe('Retryer', () => {
  it('resolves with the value of a successful attempt', async () => {
    const retryer = new Retryer({ fn: () => 'ok', canRun: () => true })
    await expect(retryer.promise).resolves.toBe('ok')
  })

  it('retries with exponential backoff, then gives up', async () => {
    const fn = vi.fn(() => Promise.reject(new Error('boom')))
    const failures: number[] = []
    const retryer = new Retryer({ fn, retry: 3, canRun: () => true, onFail: (count) => failures.push(count) })
    const settled = retryer.promise.catch((error: Error) => error.message)

    await vi.advanceTimersByTimeAsync(0)
    expect(fn).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1000) // 1st retry after 1s
    expect(fn).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(2000) // 2nd after 2s
    expect(fn).toHaveBeenCalledTimes(3)
    await vi.advanceTimersByTimeAsync(4000) // 3rd after 4s
    expect(fn).toHaveBeenCalledTimes(4)

    expect(await settled).toBe('boom')
    expect(failures).toEqual([1, 2, 3])
  })

  it('succeeds if a retry succeeds', async () => {
    let attempts = 0
    const retryer = new Retryer({
      fn: () => (++attempts < 3 ? Promise.reject(new Error('flaky')) : 'finally'),
      retryDelay: 10,
      canRun: () => true,
    })
    await vi.advanceTimersByTimeAsync(100)
    await expect(retryer.promise).resolves.toBe('finally')
    expect(attempts).toBe(3)
  })

  it('accepts a retry predicate', async () => {
    const fn = vi.fn(() => Promise.reject(new Error('404')))
    const retryer = new Retryer({ fn, retry: (_count, error: Error) => error.message !== '404', canRun: () => true })
    await expect(retryer.promise).rejects.toThrow('404')
    expect(fn).toHaveBeenCalledTimes(1)
  })

  it('cancels, rejecting with CancelledError and calling abort', async () => {
    const abort = vi.fn()
    const retryer = new Retryer({ fn: () => new Promise(() => {}), abort, canRun: () => true })
    retryer.cancel({ revert: true })

    const error = await retryer.promise.catch((e: unknown) => e)
    expect(error).toBeInstanceOf(CancelledError)
    expect((error as CancelledError).revert).toBe(true)
    expect(abort).toHaveBeenCalled()
  })

  it('pauses while it cannot run and continues when it can', async () => {
    let online = false
    const events: string[] = []
    const fn = vi.fn(() => 'data')
    const retryer = new Retryer({
      fn,
      canRun: () => online,
      onPause: () => events.push('pause'),
      onContinue: () => events.push('continue'),
    })

    await vi.advanceTimersByTimeAsync(1000)
    expect(fn).not.toHaveBeenCalled()
    expect(retryer.isPaused).toBe(true)

    void retryer.continue() // still offline: stays paused
    expect(retryer.isPaused).toBe(true)

    online = true
    void retryer.continue()
    await expect(retryer.promise).resolves.toBe('data')
    expect(events).toEqual(['pause', 'continue'])
  })
})
