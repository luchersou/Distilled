/**
 * What a running test can see: the current test, its context, and the
 * timeout that races its body.
 */
import { getSafeTimers } from '../utils/safe-timers.ts'
import { getTestHooks } from './map.ts'
import type { Test, TestContext, VitestRunner } from './types.ts'

let currentTest: Test | undefined

/** The test whose body or hooks are running: how a global `expect` knows where it is. */
export const getCurrentTest = (): Test | undefined => currentTest
export const setCurrentTest = (test: Test | undefined): void => void (currentTest = test)

/** Thrown by `context.skip()`; the runner turns it into a skipped result, not a failure. */
export class PendingError extends Error {
  code = 'VITEST_PENDING'
  note: string | undefined
  constructor(note: string | undefined) {
    super('Test is skipped')
    this.note = note
  }
}

export function createTestContext(test: Test, runner: VitestRunner): TestContext {
  const context = {
    task: test,
    skip(conditionOrNote?: boolean | string, note?: string) {
      if (conditionOrNote === false) return
      throw new PendingError(typeof conditionOrNote === 'string' ? conditionOrNote : note)
    },
    onTestFinished: (fn) => void getTestHooks(test).onFinished.push(fn),
    onTestFailed: (fn) => void getTestHooks(test).onFailed.push(fn),
    expect: undefined,
  } as TestContext
  return runner.extendTaskContext?.(context) ?? context
}

/**
 * Races `fn` against a real timer. Only promises can time out: a body that
 * blocks the thread with a busy loop is never interrupted, here or in Vitest.
 * The timer is a safe one: fake timers in the test cannot freeze it.
 */
export function withTimeout<A extends unknown[]>(
  fn: (...args: A) => unknown,
  timeout: number,
  kind: 'Test' | 'Hook',
): (...args: A) => unknown {
  if (timeout <= 0 || timeout === Infinity) return fn
  const { setTimeout, clearTimeout } = getSafeTimers()
  return (...args) => {
    const result = fn(...args)
    if (!(result instanceof Promise)) return result
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const hint =
          kind === 'Test'
            ? 'If this is a long-running test, pass a timeout value as the last argument or configure it globally with "testTimeout".'
            : 'If this is a long-running hook, pass a timeout value as the last argument or configure it globally with "hookTimeout".'
        reject(new Error(`${kind} timed out in ${timeout}ms.\n${hint}`))
      }, timeout)
      result.then(resolve, reject).finally(() => clearTimeout(timer))
    })
  }
}
