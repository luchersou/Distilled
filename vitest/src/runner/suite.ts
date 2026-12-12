/**
 * The collector: `describe` and `test` do not run anything, they record.
 *
 * Importing a test file calls `describe` and `test` at its top level. Each
 * call adds an entry to the current suite collector. `describe`'s callback
 * is not run right away either: it runs later, when the runner collects
 * that suite, with the collector set as current, so the `test` calls inside
 * land in it. Callbacks may be async. The result is a tree of tasks (see
 * types.ts), complete before the first test runs: this is why `.only`
 * anywhere in a file can skip tests declared before it.
 */
import { display } from '../utils/display.ts'
import { createChainable, type ChainableFunction } from './chain.ts'
import { createTestContext, withTimeout } from './context.ts'
import { mergeFixtures, withFixtures, type Fixtures } from './fixture.ts'
import { createSuiteHooks, setFn, setHooks, setTestContext } from './map.ts'
import type { File, RunMode, Suite, SuiteHooks, Test, TestFunction, TestOptions, VitestRunner } from './types.ts'

interface SuiteCollector {
  type: 'collector'
  name: string
  mode: RunMode
  options: TestOptions
  tasks: (Test | SuiteCollector)[]
  hooks: SuiteHooks
  test(name: string, fn: Function | undefined, options: TestOptions & { fixtures?: Fixtures }): Test
  collect(file: File): Promise<Suite>
}

let runner: VitestRunner | undefined
let defaultSuite: SuiteCollector | undefined
let currentSuite: SuiteCollector | undefined

/** Before a file is imported: a fresh root collector for its top-level calls. */
export function clearCollectorContext(currentRunner: VitestRunner): SuiteCollector {
  runner = currentRunner
  defaultSuite = createSuiteCollector('', undefined, 'run', {})
  currentSuite = undefined
  return defaultSuite
}

export function getRunner(): VitestRunner {
  if (!runner) throw new Error('Vitest failed to find the runner. This is a bug in Vitest, or the test file was imported outside of a test run.')
  return runner
}

export function getCurrentSuite(): SuiteCollector {
  const suite = currentSuite ?? defaultSuite
  if (!suite) getRunner()
  return suite!
}

const modeOf = (flags: TestOptions, hasBody: boolean): RunMode =>
  flags.only ? 'only' : flags.skip ? 'skip' : flags.todo || !hasBody ? 'todo' : 'run'

function createSuiteCollector(
  name: string,
  factory: ((test: TestAPI) => unknown) | undefined,
  mode: RunMode,
  options: TestOptions,
): SuiteCollector {
  const tasks: (Test | SuiteCollector)[] = []
  const hooks = createSuiteHooks()

  const collector: SuiteCollector = {
    type: 'collector',
    name,
    mode,
    options,
    tasks,
    hooks,
    test(name, fn, testOptions) {
      const config = getRunner().config
      // Concurrency is inherited from the suite; `.sequential` opts out again.
      const concurrent = !testOptions.sequential && Boolean(testOptions.concurrent || options.concurrent)
      const test: Test = {
        id: '',
        type: 'test',
        name,
        mode: modeOf(testOptions, fn !== undefined),
        file: undefined!,
        timeout: testOptions.timeout ?? options.timeout ?? config.testTimeout,
        retry: testOptions.retry ?? options.retry ?? config.retry,
        concurrent,
      }
      if (testOptions.fails) test.fails = true
      if (fn) {
        const context = createTestContext(test, getRunner())
        setTestContext(test, context)
        const body = withTimeout(withFixtures(fn, testOptions.fixtures), test.timeout, 'Test')
        setFn(test, async () => body(context))
      }
      tasks.push(test)
      return test
    },
    async collect(file) {
      const suite: Suite = { id: '', type: 'suite', name, mode, file, tasks: [] }
      if (options.concurrent) suite.concurrent = true
      setHooks(suite, hooks)
      if (factory) {
        const previous = currentSuite
        currentSuite = collector
        try {
          await factory(test)
        } finally {
          currentSuite = previous
        }
      }
      for (const entry of tasks) {
        const task = entry.type === 'collector' ? await entry.collect(file) : entry
        task.suite = suite
        task.file = file
        suite.tasks.push(task)
      }
      return suite
    },
  }
  return collector
}

/** `test.each([[1, 2, 3]])('add(%i, %i) = %i', ...)`: printf-style names, or `$key` for objects. */
export function formatTitle(template: string, items: unknown[], index: number): string {
  let i = 0
  let title = template.replace(/%[sdifjoO#$%]/g, (token) => {
    if (token === '%%') return '%'
    if (token === '%#') return String(index)
    if (token === '%$') return String(index + 1)
    const value = items[i++]
    switch (token) {
      case '%s':
        return typeof value === 'string' ? value : display(value)
      case '%d':
      case '%f':
        return String(Number(value))
      case '%i':
        return String(Math.trunc(Number(value)))
      case '%j':
        return JSON.stringify(value)
      default:
        return display(value)
    }
  })
  const [first] = items
  if (items.length === 1 && typeof first === 'object' && first !== null) {
    title = title.replace(/\$([\w.]+)/g, (whole, path: string) => {
      const value = path.split('.').reduce<any>((obj, key) => obj?.[key], first)
      return value === undefined && !(path.split('.')[0]! in first) ? whole : display(value)
    })
  }
  return title
}

/** Accepts `(name, fn, timeout)`, `(name, fn, options)` and `(name, options, fn)`. */
function parseArguments(fnOrOptions: unknown, optionsOrFn: unknown): { fn: Function | undefined; options: TestOptions } {
  if (typeof fnOrOptions === 'object' && fnOrOptions !== null)
    return { fn: optionsOrFn as Function | undefined, options: fnOrOptions as TestOptions }
  const options = typeof optionsOrFn === 'number' ? { timeout: optionsOrFn } : ((optionsOrFn as TestOptions) ?? {})
  return { fn: fnOrOptions as Function | undefined, options }
}

const formatName = (name: string | Function) => (typeof name === 'function' ? name.name || '<anonymous>' : String(name))

type ChainKeys = 'concurrent' | 'sequential' | 'skip' | 'only' | 'todo' | 'fails'
type TestFn = (name: string | Function, fn?: TestFunction | TestOptions | number, options?: TestOptions | number | TestFunction) => void
type EachFn = <T>(cases: readonly T[]) => (name: string, fn: (...args: T extends readonly any[] ? T : [T]) => unknown, options?: TestOptions | number) => void
export type TestAPI = ChainableFunction<
  ChainKeys,
  TestFn,
  {
    each: EachFn
    skipIf(condition: unknown): TestAPI
    runIf(condition: unknown): TestAPI
    extend(fixtures: Record<string, unknown>): TestAPI
  }
>
export type SuiteAPI = ChainableFunction<
  Exclude<ChainKeys, 'fails'>,
  (name: string | Function, fn?: (() => unknown) | TestOptions, options?: TestOptions | number | (() => unknown)) => void,
  { each: EachFn; skipIf(condition: unknown): SuiteAPI; runIf(condition: unknown): SuiteAPI }
>

/** The static helpers shared by `test` and `describe`. They read the chain's flags from `this`. */
function addStatics(fn: any) {
  fn.each = function (this: any, cases: unknown[]) {
    const api = this
    return (name: string, body: Function, options?: TestOptions | number) => {
      cases.forEach((item, index) => {
        const items = Array.isArray(item) ? item : [item]
        api(formatTitle(name, items, index), body && (() => body(...items)), options)
      })
    }
  }
  fn.skipIf = function (this: any, condition: unknown) {
    return condition ? this.skip : this
  }
  fn.runIf = function (this: any, condition: unknown) {
    return condition ? this : this.skip
  }
}

function createTest(fixtures?: Fixtures): TestAPI {
  const fn = function (this: Record<string, boolean>, name: string | Function, a?: unknown, b?: unknown) {
    const { fn: body, options } = parseArguments(a, b)
    getCurrentSuite().test(formatName(name), body, { ...this, ...options, fixtures: (this as any).fixtures ?? fixtures })
  }
  addStatics(fn)
  ;(fn as any).extend = function (this: any, defs: Record<string, unknown>) {
    return createTest(mergeFixtures(this.chainContext?.fixtures ?? fixtures, defs))
  }
  return createChainable(['concurrent', 'sequential', 'skip', 'only', 'todo', 'fails'], fn, { fixtures }) as unknown as TestAPI
}

function createSuite(): SuiteAPI {
  const fn = function (this: Record<string, boolean>, name: string | Function, a?: unknown, b?: unknown) {
    const { fn: factory, options } = parseArguments(a, b)
    const parent = getCurrentSuite()
    const flags = { ...this, ...options }
    // A nested suite inherits its parent's options; its own flags win.
    const inherited: TestOptions = { ...parent.options, ...flags }
    if (flags.sequential) inherited.concurrent = false
    if (parent.mode === 'skip' || parent.mode === 'todo') flags.skip = true
    const collector = createSuiteCollector(formatName(name), factory as any, modeOf(flags, factory !== undefined), inherited)
    parent.tasks.push(collector)
  }
  addStatics(fn)
  return createChainable(['concurrent', 'sequential', 'skip', 'only', 'todo'], fn) as unknown as SuiteAPI
}

export const test: TestAPI = createTest()
export const it: TestAPI = test
export const describe: SuiteAPI = createSuite()
export const suite: SuiteAPI = describe
