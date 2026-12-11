/**
 * Hooks are registered on the suite being collected, like tests. Where a
 * hook is written decides which tests it wraps: at the top of a file, every
 * test in the file; inside a `describe`, the tests of that suite and of the
 * suites nested in it.
 *
 * `beforeAll` and `beforeEach` may return a cleanup function, which runs as
 * if it were the matching `after` hook.
 */
import { getCurrentTest, withTimeout } from './context.ts'
import { getTestHooks } from './map.ts'
import { getCurrentSuite, getRunner } from './suite.ts'
import type { AfterAllHook, AfterEachHook, BeforeAllHook, BeforeEachHook, TestContext } from './types.ts'

const hookTimeout = (timeout: number | undefined) => timeout ?? getRunner().config.hookTimeout

export function beforeAll(fn: BeforeAllHook, timeout?: number): void {
  getCurrentSuite().hooks.beforeAll.push(withTimeout(fn, hookTimeout(timeout), 'Hook') as BeforeAllHook)
}

export function afterAll(fn: AfterAllHook, timeout?: number): void {
  getCurrentSuite().hooks.afterAll.push(withTimeout(fn, hookTimeout(timeout), 'Hook') as AfterAllHook)
}

export function beforeEach(fn: BeforeEachHook, timeout?: number): void {
  getCurrentSuite().hooks.beforeEach.push(withTimeout(fn, hookTimeout(timeout), 'Hook') as BeforeEachHook)
}

export function afterEach(fn: AfterEachHook, timeout?: number): void {
  getCurrentSuite().hooks.afterEach.push(withTimeout(fn, hookTimeout(timeout), 'Hook') as AfterEachHook)
}

function currentTestOrThrow(name: string) {
  const test = getCurrentTest()
  if (!test) throw new Error(`Hook ${name}() can only be called inside a test`)
  return test
}

/** Runs after the current test and its `afterEach` hooks, whatever the result. */
export function onTestFinished(fn: (context: TestContext) => unknown): void {
  getTestHooks(currentTestOrThrow('onTestFinished')).onFinished.push(fn)
}

/** Runs after the current test, only if it failed. */
export function onTestFailed(fn: (context: TestContext) => unknown): void {
  getTestHooks(currentTestOrThrow('onTestFailed')).onFailed.push(fn)
}
