/**
 * The functions behind the tasks, kept off the tasks themselves.
 *
 * A Test is data the reporter can read in another thread; its body is a
 * function, which cannot be sent. So bodies, hooks and per-test callbacks
 * are stored here, keyed by the task object (Vitest's `setFn`/`getFn`,
 * `setHooks`/`getHooks`).
 */
import type { Suite, SuiteHooks, Test, TestContext } from './types.ts'

const fnMap = new WeakMap<Test, () => Promise<unknown>>()
const hooksMap = new WeakMap<Suite, SuiteHooks>()
const contextMap = new WeakMap<Test, TestContext>()

type TestCallback = (context: TestContext) => unknown
const testHooksMap = new WeakMap<Test, { onFinished: TestCallback[]; onFailed: TestCallback[] }>()

export const setFn = (test: Test, fn: () => Promise<unknown>): void => void fnMap.set(test, fn)
export const getFn = (test: Test): (() => Promise<unknown>) | undefined => fnMap.get(test)

export const createSuiteHooks = (): SuiteHooks => ({ beforeAll: [], afterAll: [], beforeEach: [], afterEach: [] })
export const setHooks = (suite: Suite, hooks: SuiteHooks): void => void hooksMap.set(suite, hooks)
export const getHooks = (suite: Suite): SuiteHooks => hooksMap.get(suite) ?? createSuiteHooks()

export const setTestContext = (test: Test, context: TestContext): void => void contextMap.set(test, context)
export const getTestContext = (test: Test): TestContext | undefined => contextMap.get(test)

export function getTestHooks(test: Test): { onFinished: TestCallback[]; onFailed: TestCallback[] } {
  let hooks = testHooksMap.get(test)
  if (!hooks) testHooksMap.set(test, (hooks = { onFinished: [], onFailed: [] }))
  return hooks
}
