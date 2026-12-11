/**
 * The task tree: what the runner builds from a test file and what the
 * reporter reads.
 *
 *   File (a Suite)                      test/cart.test.ts
 *   ├── Test        "starts empty"
 *   └── Suite       "discounts"
 *       ├── Test    "applies 10%"
 *       └── Test    "never goes below zero"
 *
 * Tasks are plain data: no functions. The test bodies and hooks live in
 * WeakMaps on the side (map.ts), so the whole tree can be posted from the
 * worker to the main thread as it is, parent links included (structured
 * clone handles cycles).
 */
import type { SerializedError } from '../utils/error.ts'

/** How a task was declared, after `.only` and `-t` were applied. */
export type RunMode = 'run' | 'skip' | 'only' | 'todo'

export type TaskState = 'run' | 'pass' | 'fail' | 'skip' | 'todo'

export interface TaskResult {
  state: TaskState
  startTime?: number
  duration?: number
  errors?: SerializedError[]
  /** Which attempt this result is from, with `retry`. */
  retryCount?: number
  /** Why it was skipped: `context.skip('needs a database')`. */
  note?: string
}

interface TaskBase {
  /** Stable within a file: `<file id>_<index>_<index>...` */
  id: string
  name: string
  mode: RunMode
  /** The suite it was declared in; undefined for the file itself. */
  suite?: Suite
  file: File
  result?: TaskResult
  concurrent?: boolean
}

export interface Test extends TaskBase {
  type: 'test'
  timeout: number
  retry: number
  /** `test.fails`: passes only if the body fails. */
  fails?: boolean
}

export interface Suite extends TaskBase {
  type: 'suite'
  tasks: Task[]
}

export interface File extends Suite {
  filepath: string
  collectDuration?: number
}

export type Task = Test | Suite

export type Awaitable<T> = T | Promise<T>

/** The object a test receives as its first argument (plus its fixtures). */
export interface TestContext {
  task: Test
  /** Skips the test from inside it; with a condition, only if it is true. */
  skip(note?: string): never
  skip(condition: boolean, note?: string): void
  onTestFinished(fn: (context: TestContext) => Awaitable<void>): void
  onTestFailed(fn: (context: TestContext) => Awaitable<void>): void
  /** An `expect` bound to this test: needed by snapshots in concurrent tests. */
  expect: any
  [fixture: string]: any
}

export type TestFunction = (context: TestContext) => Awaitable<void>
export type HookCleanup = () => Awaitable<void>
export type BeforeAllHook = (suite: Suite) => Awaitable<void | HookCleanup>
export type AfterAllHook = (suite: Suite) => Awaitable<void>
export type BeforeEachHook = (context: TestContext, suite: Suite) => Awaitable<void | HookCleanup>
export type AfterEachHook = (context: TestContext, suite: Suite) => Awaitable<void>

export interface SuiteHooks {
  beforeAll: BeforeAllHook[]
  afterAll: AfterAllHook[]
  beforeEach: BeforeEachHook[]
  afterEach: AfterEachHook[]
}

export interface TestOptions {
  timeout?: number
  retry?: number
  skip?: boolean
  only?: boolean
  todo?: boolean
  concurrent?: boolean
  sequential?: boolean
  fails?: boolean
}

export interface RunnerConfig {
  testTimeout: number
  hookTimeout: number
  retry: number
  maxConcurrency: number
  /** `-t`: only tests whose full name matches run; the others are skipped. */
  testNamePattern?: RegExp
}

/** A batch of result changes, sent to whoever is listening (the main thread). */
export type TaskResultPack = [id: string, result: TaskResult | undefined]

/**
 * The runner core knows nothing about `expect`, snapshots or files on disk.
 * Whoever drives it supplies these hooks: in Vitest, `VitestTestRunner` wires
 * in expect's state and the snapshot client (runtime/test-runner.ts here).
 */
export interface VitestRunner {
  config: RunnerConfig
  importFile(filepath: string): Promise<unknown>
  onCollected?(files: File[]): Awaitable<void>
  onTaskUpdate?(packs: TaskResultPack[]): Awaitable<void>
  onBeforeRunSuite?(suite: Suite): Awaitable<void>
  onAfterRunSuite?(suite: Suite): Awaitable<void>
  onBeforeTryTask?(test: Test, options: { retry: number }): Awaitable<void>
  onAfterTryTask?(test: Test, options: { retry: number }): Awaitable<void>
  extendTaskContext?(context: TestContext): TestContext
}
