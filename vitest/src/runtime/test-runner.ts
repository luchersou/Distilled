/**
 * VitestTestRunner: the runner core plus what makes it Vitest.
 *
 * The core (runner/) only collects and runs functions. This class plugs in
 * through its hooks:
 *
 *   importFile        a dynamic import(): the module system loads the test
 *   onBeforeRunSuite  for a file: open its snapshots
 *   onBeforeTryTask   point expect's state at this test (name, file, snapshots)
 *   onAfterTryTask    await assertions left unawaited; check expect.assertions(n)
 *   onAfterRunSuite   for a file: write its snapshots, keep the summary
 *   extendTaskContext a per-test `expect` on the context
 */
import { pathToFileURL } from 'node:url'
import { createExpect, globalExpect, type ExpectStatic } from '../expect/index.ts'
import { getNames } from '../runner/collect.ts'
import type { File, RunnerConfig, Suite, Task, Test, TestContext, VitestRunner } from '../runner/types.ts'
import { SnapshotState, type SnapshotResult, type UpdateMode } from '../snapshot/state.ts'

export interface TestRunnerOptions {
  updateSnapshot?: UpdateMode
  /** Replaces the dynamic import, for tests that define files in memory. */
  importFile?: (filepath: string) => Promise<unknown>
}

export const defaultRunnerConfig: RunnerConfig = { testTimeout: 5000, hookTimeout: 10_000, retry: 0, maxConcurrency: 5 }

const isFile = (suite: Suite): suite is File => suite.file === suite

export class VitestTestRunner implements VitestRunner {
  config: RunnerConfig
  snapshotResults: SnapshotResult[] = []
  /** Set by whoever listens: the worker forwards both to the main thread. */
  onCollected?: VitestRunner['onCollected']
  onTaskUpdate?: VitestRunner['onTaskUpdate']
  private snapshotStates = new Map<File, SnapshotState>()
  private contextExpects = new WeakMap<Test, ExpectStatic>()
  private options: TestRunnerOptions

  constructor(config: Partial<RunnerConfig> = {}, options: TestRunnerOptions = {}) {
    this.config = { ...defaultRunnerConfig, ...config }
    this.options = options
  }

  importFile(filepath: string): Promise<unknown> {
    return this.options.importFile ? this.options.importFile(filepath) : import(pathToFileURL(filepath).href)
  }

  extendTaskContext(context: TestContext): TestContext {
    const expect = createExpect(context.task)
    this.contextExpects.set(context.task, expect)
    context.expect = expect
    return context
  }

  onBeforeRunSuite(suite: Suite): void {
    if (isFile(suite)) this.snapshotStates.set(suite, new SnapshotState(suite.filepath, this.options.updateSnapshot ?? 'new'))
  }

  onAfterRunSuite(suite: Suite): void {
    if (!isFile(suite)) return
    const state = this.snapshotStates.get(suite)!
    const markSkipped = (task: Task) => {
      if (task.type === 'suite') task.tasks.forEach(markSkipped)
      else if (task.mode !== 'run') state.markSnapshotsAsCheckedForTest(getNames(task).join(' > '))
    }
    markSkipped(suite)
    this.snapshotResults.push(state.save())
    this.snapshotStates.delete(suite)
  }

  onBeforeTryTask(test: Test, { retry }: { retry: number }): void {
    const snapshotState = this.snapshotStates.get(test.file)
    const currentTestName = getNames(test).join(' > ')
    if (retry > 0) snapshotState?.clearTest(currentTestName)
    const state = {
      assertionCalls: 0,
      expectedAssertionsNumber: null,
      expectedAssertionsError: null,
      isExpectingAssertions: false,
      promises: new Set<Promise<unknown>>(),
      currentTestName,
      testPath: test.file.filepath,
      snapshotState,
      task: test,
    }
    globalExpect.setState(state)
    this.contextExpects.get(test)?.setState({ ...state, promises: new Set() })
  }

  async onAfterTryTask(test: Test): Promise<void> {
    const states = [globalExpect.getState(), this.contextExpects.get(test)?.getState()].filter((s) => s !== undefined)
    // `expect(p).resolves.toBe(1)` without `await`: still part of the test.
    for (const state of states) await Promise.all(state.promises)
    const calls = states.reduce((sum, s) => sum + s.assertionCalls, 0)
    for (const state of states) {
      if (state.expectedAssertionsNumber !== null && calls !== state.expectedAssertionsNumber) {
        const error = state.expectedAssertionsError ?? new Error()
        error.message = `expected number of assertions to be ${state.expectedAssertionsNumber}, but got ${calls}`
        throw error
      }
      if (state.isExpectingAssertions && calls === 0) throw new Error('expected any number of assertion, but got none')
    }
  }
}
