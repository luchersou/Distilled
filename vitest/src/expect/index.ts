/**
 * `expect(value)`: from a matcher's `{ pass, message }` to a thrown error.
 *
 *   expect(x)            an assertion object; any property read is a matcher
 *   expect(x).not        the same, with `isNot` set: `pass` must be false
 *   expect(p).resolves   waits for the promise, then matches its value
 *   expect(p).rejects    waits for it to reject, then matches the error
 *   expect.soft(x)       a failure is recorded on the test, which goes on
 *
 * Each `expect` has a state: how many assertions ran (for
 * `expect.assertions(n)`), and which test it belongs to (for snapshots).
 * The global `expect` reads the current test from that state; a test that
 * runs concurrently gets its own `expect` on its context.
 */
import { display } from '../utils/display.ts'
import { AssertionError, processError } from '../utils/error.ts'
import type { Test } from '../runner/types.ts'
import * as asymmetric from './asymmetric.ts'
import { equals, type Tester } from './jest-utils.ts'
import { matchers as builtinMatchers, type ExpectationResult, type MatcherState, type RawMatcherFn } from './matchers.ts'

export interface ExpectState {
  assertionCalls: number
  expectedAssertionsNumber: number | null
  expectedAssertionsError: Error | null
  isExpectingAssertions: boolean
  currentTestName?: string
  testPath?: string
  task?: Test
  /** Assertions on promises that the test did not await: the runner awaits them. */
  promises: Set<Promise<unknown>>
  [key: string]: unknown
}

/** Shared by every `expect`: matchers are global, like Jest's. */
const allMatchers: Record<string, RawMatcherFn> = { ...builtinMatchers }
const customTesters: Tester[] = []

type Flags = { isNot: boolean; promise: '' | 'resolves' | 'rejects'; soft: boolean }

export type Assertion = Record<string, any> & {
  not: Assertion
  resolves: Assertion
  rejects: Assertion
}

export interface ExpectStatic {
  (actual: unknown, message?: string): Assertion
  soft(actual: unknown, message?: string): Assertion
  getState(): ExpectState
  setState(state: Partial<ExpectState>): void
  extend(matchers: Record<string, RawMatcherFn>): void
  addEqualityTesters(testers: Tester[]): void
  assertions(n: number): void
  hasAssertions(): void
  unreachable(message?: string): never
  anything(): asymmetric.Anything
  any(ctor: Function): asymmetric.Any
  objectContaining(sample: Record<string, unknown>): asymmetric.ObjectContaining
  arrayContaining(sample: unknown[]): asymmetric.ArrayContaining
  stringContaining(sample: string): asymmetric.StringContaining
  stringMatching(sample: string | RegExp): asymmetric.StringMatching
  closeTo(sample: number, precision?: number): asymmetric.CloseTo
  not: {
    objectContaining(sample: Record<string, unknown>): asymmetric.ObjectContaining
    arrayContaining(sample: unknown[]): asymmetric.ArrayContaining
    stringContaining(sample: string): asymmetric.StringContaining
    stringMatching(sample: string | RegExp): asymmetric.StringMatching
    [custom: string]: any
  }
  [custom: string]: any
}

/** The matchers added by snapshots and by users. */
export function addMatchers(matchers: Record<string, RawMatcherFn>): void {
  Object.assign(allMatchers, matchers)
}

function createState(test?: Test): ExpectState {
  return {
    assertionCalls: 0,
    expectedAssertionsNumber: null,
    expectedAssertionsError: null,
    isExpectingAssertions: false,
    promises: new Set(),
    ...(test ? { task: test } : {}),
  }
}

export function createExpect(test?: Test): ExpectStatic {
  let state = createState(test)

  /** Runs one matcher and turns a wrong `pass` into an error. */
  function check(name: string, actual: unknown, args: unknown[], flags: Flags, caller: Function): unknown {
    state.assertionCalls++
    const matcherState: MatcherState & ExpectState = {
      ...state,
      isNot: flags.isNot,
      promise: flags.promise,
      equals,
      customTesters,
      utils: { display },
    }
    const onResult = (result: ExpectationResult) => {
      if (result.pass !== flags.isNot) return
      const options = 'actual' in result && 'expected' in result && !flags.isNot ? { actual: result.actual, expected: result.expected } : {}
      const error = new AssertionError(result.message(), options)
      // The stack starts at the user's `expect(...)` line, not inside this file.
      Error.captureStackTrace(error, caller)
      if (!flags.soft) throw error
      const task = state.task
      if (!task?.result) throw error
      task.result.state = 'fail'
      ;(task.result.errors ??= []).push(processError(error))
    }
    const result = allMatchers[name]!.call(matcherState, actual, ...args)
    return result instanceof Promise ? result.then(onResult) : onResult(result)
  }

  function createAssertion(actual: unknown, flags: Flags): Assertion {
    return new Proxy({} as Assertion, {
      get(_, key) {
        if (key === 'not') return createAssertion(actual, { ...flags, isNot: !flags.isNot })
        if (key === 'resolves' || key === 'rejects') return createAssertion(actual, { ...flags, promise: key })
        if (typeof key !== 'string' || !(key in allMatchers)) return undefined
        const matcher = (...args: unknown[]): unknown => {
          if (!flags.promise) return check(key, actual, args, flags, matcher)
          const promise = typeof actual === 'function' ? actual() : actual
          if (typeof promise?.then !== 'function')
            throw new TypeError(`You must provide a Promise to expect() when using .${flags.promise}, not '${typeof promise}'.`)
          // The stack of this call is the useful one; by the time the promise settles it is gone.
          const stackHolder = new Error()
          Error.captureStackTrace(stackHolder, matcher)
          const rethrow = (error: unknown) => {
            if (error instanceof AssertionError) error.stack = `${error.name}: ${error.message}\n${stackHolder.stack!.split('\n').slice(1).join('\n')}`
            throw error
          }
          const result = promise.then(
            (value: unknown) => {
              if (flags.promise === 'rejects') {
                state.assertionCalls++
                throw new AssertionError(`promise resolved "${display(value)}" instead of rejecting`)
              }
              return check(key, value, args, flags, matcher)
            },
            (error: unknown) => {
              if (flags.promise === 'resolves') {
                state.assertionCalls++
                throw new AssertionError(`promise rejected "${display(error)}" instead of resolving`)
              }
              return check(key, error, args, flags, matcher)
            },
          ).catch(rethrow)
          state.promises.add(result)
          result.then(() => state.promises.delete(result), () => {})
          return result
        }
        return matcher
      },
    })
  }

  const expect = ((actual: unknown) => createAssertion(actual, { isNot: false, promise: '', soft: false })) as ExpectStatic
  expect.soft = (actual) => createAssertion(actual, { isNot: false, promise: '', soft: true })
  expect.getState = () => state
  expect.setState = (next) => void (state = { ...state, ...next })
  expect.extend = (matchers) => {
    addMatchers(matchers)
    for (const name of Object.keys(matchers)) defineAsymmetric(name)
  }
  expect.addEqualityTesters = (testers) => void customTesters.push(...testers)
  expect.assertions = (n) => {
    state.expectedAssertionsNumber = n
    state.expectedAssertionsError = new Error()
  }
  expect.hasAssertions = () => {
    state.isExpectingAssertions = true
  }
  expect.unreachable = (message) => {
    throw new AssertionError(`expected${message ? ` "${message}" ` : ' '}not to be reached`)
  }
  expect.anything = () => new asymmetric.Anything()
  expect.any = (ctor) => new asymmetric.Any(ctor)
  expect.objectContaining = (sample) => new asymmetric.ObjectContaining(sample)
  expect.arrayContaining = (sample) => new asymmetric.ArrayContaining(sample)
  expect.stringContaining = (sample) => new asymmetric.StringContaining(sample)
  expect.stringMatching = (sample) => new asymmetric.StringMatching(typeof sample === 'string' ? new RegExp(sample) : sample)
  expect.closeTo = (sample, precision) => new asymmetric.CloseTo(sample, precision)
  expect.not = {
    objectContaining: (sample: Record<string, unknown>) => new asymmetric.ObjectContaining(sample, true),
    arrayContaining: (sample: unknown[]) => new asymmetric.ArrayContaining(sample, true),
    stringContaining: (sample: string) => new asymmetric.StringContaining(sample, true),
    stringMatching: (sample: string | RegExp) => new asymmetric.StringMatching(typeof sample === 'string' ? new RegExp(sample) : sample, true),
  }

  /** A custom matcher also works asymmetrically: `expect.toBeEven()`, `expect.not.toBeEven()`. */
  function defineAsymmetric(name: string) {
    const make = (inverse: boolean) => (...args: unknown[]) =>
      new (class extends asymmetric.AsymmetricMatcher<unknown[]> {
        asymmetricMatch(other: unknown) {
          const result = allMatchers[name]!.call({ ...state, isNot: inverse, promise: '', equals, customTesters, utils: { display } }, other, ...args)
          return (result as ExpectationResult).pass !== inverse
        }
        toString() {
          return `${inverse ? 'not.' : ''}${name}`
        }
      })(args, inverse)
    expect[name] = make(false)
    expect.not[name] = make(true)
  }
  for (const name of Object.keys(allMatchers)) if (!(name in builtinMatchers)) defineAsymmetric(name)

  return expect
}

/** The `expect` test files import. The runner points its state at the running test. */
export const globalExpect: ExpectStatic = createExpect()
