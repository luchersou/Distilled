import { afterEach, beforeEach, vi } from 'vitest'
import { MemoryRedis } from '../src/index.ts'

/**
 * Fake clock and timers, so tests can jump over lock TTLs and backoffs.
 * `setImmediate` stays real: `flush()` uses it to let every pending promise run.
 */
export function useFakeTime(): void {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
    vi.setSystemTime(1_700_000_000_000)
  })
  afterEach(() => {
    vi.useRealTimers()
  })
}

/** Lets all pending promise chains run, without moving the clock. */
export async function flush(rounds = 20): Promise<void> {
  for (let i = 0; i < rounds; i++) await new Promise((resolve) => setImmediate(resolve))
}

/** Moves the clock forward, firing timers and letting their promises settle. */
export async function advance(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms)
  await flush()
}

/** Flushes until `condition` holds, or fails after many rounds. */
export async function until(condition: () => boolean | Promise<boolean>, message = 'condition'): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (await condition()) return
    await flush(5)
  }
  throw new Error(`Timed out waiting for ${message}`)
}

/** A promise you can resolve or reject from outside: a processor that waits for the test. */
export function deferred<T = void>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

/** A fresh store per test, and a list of things to close after it. */
export function useConnection() {
  const context = {
    connection: new MemoryRedis(),
    closers: [] as Array<{ close(force?: boolean): Promise<void> }>,
    /** Registers something to close at the end of the test. */
    track<T extends { close(force?: boolean): Promise<void> }>(item: T): T {
      context.closers.push(item)
      return item
    },
  }
  beforeEach(() => {
    context.connection = new MemoryRedis()
    context.closers = []
  })
  afterEach(async () => {
    await Promise.all(context.closers.map((item) => item.close(true)))
  })
  return context
}
