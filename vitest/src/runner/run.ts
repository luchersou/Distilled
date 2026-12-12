/**
 * Running the tree.
 *
 *   runSuite:  beforeAll ─► children (in order, or concurrent groups at once) ─► afterAll
 *   runTest:   for each attempt (1 + retry):
 *                beforeEach (outer suites first) ─► body ─► afterEach (inner first)
 *                ─► cleanups returned by beforeEach ─► fixture teardowns
 *              then onTestFinished, and onTestFailed if it failed
 *
 * Every error is caught and recorded on the task's result: a failing test
 * never stops its neighbors. Results are sent as they change through
 * `runner.onTaskUpdate`, which is how the main thread follows a file that
 * runs in a worker.
 */
import { processError } from '../utils/error.ts'
import { getSafeTimers } from '../utils/safe-timers.ts'
import { collectTests } from './collect.ts'
import { PendingError, setCurrentTest } from './context.ts'
import { callFixtureCleanup } from './fixture.ts'
import { getFn, getHooks, getTestContext, getTestHooks } from './map.ts'
import type { File, HookCleanup, Suite, Task, TaskResult, Test, TestContext, VitestRunner } from './types.ts'

const now = () => getSafeTimers().performanceNow()

function updateTask(task: Task, runner: VitestRunner): void {
  void runner.onTaskUpdate?.([[task.id, task.result]])
}

function failTask(result: TaskResult, error: unknown): void {
  if (error instanceof PendingError) {
    result.state = 'skip'
    if (error.note) result.note = error.note
    return
  }
  result.state = 'fail'
  ;(result.errors ??= []).push(processError(error))
}

/**
 * The hooks of `name` for this suite, in the order they run. `beforeEach`
 * runs the parents' hooks first (the outside is set up before the inside);
 * `afterEach` runs the suite's own first, in reverse order of declaration,
 * like a stack (Vitest's default `sequence.hooks: 'stack'`).
 */
async function callSuiteHook(
  suite: Suite,
  name: 'beforeAll' | 'afterAll' | 'beforeEach' | 'afterEach',
  args: unknown[],
): Promise<HookCleanup[]> {
  const cleanups: HookCleanup[] = []
  if (name === 'beforeEach' && suite.suite) cleanups.push(...(await callSuiteHook(suite.suite, name, args)))
  const hooks = [...getHooks(suite)[name]] as Function[]
  if (name === 'afterAll' || name === 'afterEach') hooks.reverse()
  for (const hook of hooks) {
    const cleanup = await hook(...args)
    if (typeof cleanup === 'function') cleanups.push(cleanup as HookCleanup)
  }
  if (name === 'afterEach' && suite.suite) await callSuiteHook(suite.suite, name, args)
  return cleanups
}

async function callCleanups(cleanups: HookCleanup[]): Promise<void> {
  for (const cleanup of cleanups.reverse()) await cleanup()
}

export async function runTest(test: Test, runner: VitestRunner): Promise<void> {
  if (test.mode !== 'run') {
    test.result = { state: test.mode === 'todo' ? 'todo' : 'skip' }
    updateTask(test, runner)
    return
  }
  const start = now()
  test.result = { state: 'run', startTime: Date.now(), retryCount: 0 }
  updateTask(test, runner)
  const suite = test.suite ?? test.file
  const context = getTestContext(test)!

  for (let retryCount = 0; retryCount <= test.retry; retryCount++) {
    // A new attempt starts clean; only the last attempt's errors are reported.
    test.result.state = 'run'
    test.result.retryCount = retryCount
    delete test.result.errors
    setCurrentTest(test)
    let cleanups: HookCleanup[] = []
    try {
      await runner.onBeforeTryTask?.(test, { retry: retryCount })
      cleanups = await callSuiteHook(suite, 'beforeEach', [context, suite])
      await getFn(test)!()
      await runner.onAfterTryTask?.(test, { retry: retryCount })
      // A soft assertion may already have failed the test without throwing.
      if (test.result.state === 'run') test.result.state = 'pass'
    } catch (error) {
      failTask(test.result, error)
    }
    try {
      await callSuiteHook(suite, 'afterEach', [context, suite])
      await callCleanups(cleanups)
      await callFixtureCleanup(context)
    } catch (error) {
      failTask(test.result, error)
    }
    await callTestHooks(test, context)
    setCurrentTest(undefined)
    if ((test.result.state as TaskResult['state']) !== 'fail') break
  }

  // `test.fails`: the expectation is inverted.
  if (test.fails && test.result.state !== 'skip') {
    if (test.result.state === 'pass') failTask(test.result, new Error('Expect test to fail'))
    else {
      test.result.state = 'pass'
      delete test.result.errors
    }
  }
  test.result.duration = now() - start
  updateTask(test, runner)
}

async function callTestHooks(test: Test, context: TestContext): Promise<void> {
  const { onFinished, onFailed } = getTestHooks(test)
  const hooks = [...onFinished.reverse(), ...(test.result!.state === 'fail' ? onFailed : [])]
  onFinished.length = 0
  onFailed.length = 0
  for (const hook of hooks) {
    try {
      await hook(context)
    } catch (error) {
      failTask(test.result!, error)
    }
  }
}

function markTasksAsSkipped(suite: Suite, runner: VitestRunner): void {
  for (const t of suite.tasks) {
    t.mode = 'skip'
    t.result = { state: 'skip' }
    updateTask(t, runner)
    if (t.type === 'suite') markTasksAsSkipped(t, runner)
  }
}

const hasFailed = (tasks: Task[]): boolean =>
  tasks.some((t) => t.result?.state === 'fail' || (t.type === 'suite' && hasFailed(t.tasks)))

/** Consecutive concurrent children form one group, run at once; the others run one by one. */
function partitionSuiteChildren(suite: Suite): Task[][] {
  const groups: Task[][] = []
  let concurrent: Task[] = []
  for (const task of suite.tasks) {
    if (task.concurrent) {
      concurrent.push(task)
      continue
    }
    if (concurrent.length) groups.push(concurrent)
    concurrent = []
    groups.push([task])
  }
  if (concurrent.length) groups.push(concurrent)
  return groups
}

/** At most `max` promises at once (Vitest's `maxConcurrency`, default 5). */
function limitConcurrency(max: number) {
  let active = 0
  const queue: (() => void)[] = []
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active >= max) await new Promise<void>((resolve) => queue.push(resolve))
    active++
    try {
      return await fn()
    } finally {
      active--
      queue.shift()?.()
    }
  }
}

export async function runSuite(suite: Suite, runner: VitestRunner): Promise<void> {
  await runner.onBeforeRunSuite?.(suite)
  const start = now()
  // A file that failed to import already has its result.
  if (suite.result?.state === 'fail') {
    await runner.onAfterRunSuite?.(suite)
    return
  }
  suite.result = { state: 'run', startTime: Date.now() }
  updateTask(suite, runner)

  if (suite.mode === 'skip' || suite.mode === 'todo') {
    suite.result.state = suite.mode
    markTasksAsSkipped(suite, runner)
  } else {
    let cleanups: HookCleanup[] = []
    try {
      cleanups = await callSuiteHook(suite, 'beforeAll', [suite])
    } catch (error) {
      // Without its setup, nothing in the suite can run.
      failTask(suite.result, error)
      markTasksAsSkipped(suite, runner)
    }
    if (suite.result.state !== 'fail') {
      const limit = limitConcurrency(runner.config.maxConcurrency)
      for (const group of partitionSuiteChildren(suite)) {
        if (group.length > 1 || group[0]!.concurrent) await Promise.all(group.map((t) => limit(() => runSuiteChild(t, runner))))
        else await runSuiteChild(group[0]!, runner)
      }
    }
    try {
      await callSuiteHook(suite, 'afterAll', [suite])
      await callCleanups(cleanups)
    } catch (error) {
      failTask(suite.result, error)
    }
    if (suite.result.state === 'run') suite.result.state = hasFailed(suite.tasks) ? 'fail' : 'pass'
  }
  suite.result.duration = now() - start
  updateTask(suite, runner)
  await runner.onAfterRunSuite?.(suite)
}

const runSuiteChild = (task: Task, runner: VitestRunner) =>
  task.type === 'test' ? runTest(task, runner) : runSuite(task, runner)

/** Collect, report what was collected, run. One call per batch of files. */
export async function startTests(paths: string[], runner: VitestRunner, root = process.cwd()): Promise<File[]> {
  const files = await collectTests(paths, runner, root)
  await runner.onCollected?.(files)
  for (const file of files) await runSuite(file, runner)
  return files
}
