/**
 * The built-in matchers.
 *
 * Every matcher has the shape of a custom one from `expect.extend`: called
 * with the matcher state as `this` (is it negated? which test is running?),
 * the received value and the expected arguments, it returns `{ pass,
 * message }`. The caller (expect/index.ts) does the rest: flips `pass` under
 * `.not`, counts the assertion, throws. Vitest writes these as Chai
 * plugins, so its messages read like Chai's (`expected 1 to be 2`); the
 * shape here is Jest's, which Vitest also exposes for `expect.extend`.
 */
import { display } from '../utils/display.ts'
import { isMockFunction, type Mock } from '../spy/index.ts'
import { equals, getPath, isObject, subsetEquality, type Tester } from './jest-utils.ts'

export interface MatcherState {
  isNot: boolean
  promise: '' | 'resolves' | 'rejects'
  equals(a: unknown, b: unknown, customTesters?: Tester[], strictCheck?: boolean): boolean
  customTesters: Tester[]
  utils: { display: typeof display }
  currentTestName?: string
  testPath?: string
}

export interface ExpectationResult {
  pass: boolean
  message: () => string
  /** With both set, a failure shows a diff of the two. */
  actual?: unknown
  expected?: unknown
}

export type RawMatcherFn = (this: MatcherState, received: any, ...expected: any[]) => ExpectationResult | Promise<ExpectationResult>

/** `expected <received> [not ]<rest>`: the Chai sentence. */
const message = (state: MatcherState, received: unknown, rest: string) => () =>
  `expected ${display(received)} ${state.isNot ? 'not ' : ''}${rest}`

function assertSpy(received: unknown): Mock {
  if (!isMockFunction(received)) throw new TypeError(`${display(received)} is not a spy or a call to a spy!`)
  return received
}

const spyName = (spy: Mock) => `"${spy.getMockName()}"`
const ordinal = (n: number) => `${n}${['th', 'st', 'nd', 'rd'][n % 100 > 10 && n % 100 < 14 ? 0 : n % 10] ?? 'th'}`

export const matchers: Record<string, RawMatcherFn> = {
  toBe(received, expected) {
    const pass = Object.is(received, expected)
    // Same shape, different identity: the classic mistake, worth a hint.
    const hint = !pass && !this.isNot && equals(received, expected, [], true) ? '\n\nIf it should pass with deep equality, replace "toBe" with "toStrictEqual"' : ''
    return { pass, message: () => message(this, received, `to be ${display(expected)} // Object.is equality`)() + hint, actual: received, expected }
  },
  toEqual(received, expected) {
    const pass = equals(received, expected, this.customTesters)
    return { pass, message: message(this, received, `to deeply equal ${display(expected)}`), actual: received, expected }
  },
  toStrictEqual(received, expected) {
    const pass = equals(received, expected, this.customTesters, true)
    return { pass, message: message(this, received, `to strictly equal ${display(expected)}`), actual: received, expected }
  },
  toMatchObject(received, expected) {
    const pass = equals(received, expected, [...this.customTesters, subsetEquality])
    return { pass, message: message(this, received, `to match object ${display(expected)}`), actual: received, expected }
  },
  toBeTruthy(received) {
    return { pass: Boolean(received), message: message(this, received, 'to be truthy') }
  },
  toBeFalsy(received) {
    return { pass: !received, message: message(this, received, 'to be falsy') }
  },
  toBeNull(received) {
    return { pass: received === null, message: message(this, received, 'to be null') }
  },
  toBeUndefined(received) {
    return { pass: received === undefined, message: message(this, received, 'to be undefined') }
  },
  toBeDefined(received) {
    return { pass: received !== undefined, message: message(this, received, 'to be defined') }
  },
  toBeNaN(received) {
    return { pass: Number.isNaN(received), message: message(this, received, 'to be NaN') }
  },
  toBeGreaterThan(received, expected) {
    return { pass: received > expected, message: message(this, received, `to be greater than ${display(expected)}`) }
  },
  toBeGreaterThanOrEqual(received, expected) {
    return { pass: received >= expected, message: message(this, received, `to be greater than or equal to ${display(expected)}`) }
  },
  toBeLessThan(received, expected) {
    return { pass: received < expected, message: message(this, received, `to be less than ${display(expected)}`) }
  },
  toBeLessThanOrEqual(received, expected) {
    return { pass: received <= expected, message: message(this, received, `to be less than or equal to ${display(expected)}`) }
  },
  /** `0.1 + 0.2` is close to `0.3`: the difference is below half a unit of the last digit kept. */
  toBeCloseTo(received, expected, precision = 2) {
    const difference = Math.abs(expected - received)
    const pass = received === expected || difference < 10 ** -precision / 2
    return { pass, message: message(this, received, `to be close to ${expected}, received difference is ${difference}, but expected ${10 ** -precision / 2}`) }
  },
  toContain(received, item) {
    const pass = typeof received === 'string' ? received.includes(String(item)) : [...(received ?? [])].includes(item)
    return { pass, message: message(this, received, `to include ${display(item)}`) }
  },
  toContainEqual(received, item) {
    const pass = [...(received ?? [])].some((value) => equals(value, item, this.customTesters))
    return { pass, message: message(this, received, `to deep equally contain ${display(item)}`) }
  },
  toHaveLength(received, length) {
    const pass = received?.length === length
    return { pass, message: message(this, received, `to have a length of ${length} but got ${received?.length}`) }
  },
  toHaveProperty(received, path, ...value) {
    const { found, value: actual } = getPath(received, path)
    const shown = Array.isArray(path) ? path.join('.') : path
    if (value.length === 0) return { pass: found, message: message(this, received, `to have property "${shown}"`) }
    const pass = found && equals(actual, value[0], this.customTesters)
    return { pass, message: message(this, received, `to have property "${shown}" with value ${display(value[0])}`), actual, expected: value[0] }
  },
  toMatch(received, expected) {
    if (typeof received !== 'string') throw new TypeError(`.toMatch() expects to receive a string, but got ${typeof received}`)
    const pass = typeof expected === 'string' ? received.includes(expected) : expected.test(received)
    return { pass, message: message(this, received, typeof expected === 'string' ? `to include ${display(expected)}` : `to match ${expected}`) }
  },
  toBeInstanceOf(received, ctor) {
    return { pass: received instanceof ctor, message: message(this, received, `to be an instance of ${ctor.name}`) }
  },
  toBeTypeOf(received, type) {
    return { pass: typeof received === type, message: message(this, received, `to be type of '${type}'`) }
  },
  toSatisfy(received, predicate) {
    return { pass: Boolean(predicate(received)), message: message(this, received, `to satisfy ${display(predicate)}`) }
  },
  toThrow(received, expected) {
    let thrown: { value: unknown } | undefined
    if (this.promise === 'rejects') thrown = { value: received }
    else {
      if (typeof received !== 'function') throw new TypeError(`expected ${display(received)} to be a function`)
      try {
        received()
      } catch (error) {
        thrown = { value: error }
      }
    }
    const thrownMessage = isObject(thrown?.value) ? String(thrown.value.message) : String(thrown?.value)
    const got = thrown ? ` but got '${thrownMessage}'` : ''
    if (expected === undefined) return { pass: thrown !== undefined, message: () => `expected function ${this.isNot ? 'not ' : ''}to throw an error, but it ${thrown ? 'did' : "didn't"}` }
    if (typeof expected === 'string') return { pass: Boolean(thrown) && thrownMessage.includes(expected), message: () => `expected error ${this.isNot ? 'not ' : ''}to include '${expected}'${got}` }
    if (expected instanceof RegExp) return { pass: Boolean(thrown) && expected.test(thrownMessage), message: () => `expected error ${this.isNot ? 'not ' : ''}to match ${expected}${got}` }
    if (typeof expected === 'function') return { pass: thrown?.value instanceof expected, message: () => `expected error ${this.isNot ? 'not ' : ''}to be instance of ${expected.name}${got}` }
    const expectedMessage = expected instanceof Error ? expected.message : expected
    const pass = Boolean(thrown) && equals(thrown!.value instanceof Error ? thrown!.value.message : thrown!.value, expectedMessage)
    return { pass, message: () => `expected a thrown error ${this.isNot ? 'not ' : ''}to be ${display(expected)}`, actual: thrownMessage, expected: expectedMessage }
  },

  // Spies: `vi.fn()` keeps every call, so these read its history.
  toHaveBeenCalled(received) {
    const spy = assertSpy(received)
    const calls = spy.mock.calls.length
    return { pass: calls > 0, message: () => `expected ${spyName(spy)} ${this.isNot ? 'to not be called at all, but actually been called ' + calls + ' times' : 'to be called at least once'}` }
  },
  toHaveBeenCalledTimes(received, times) {
    const spy = assertSpy(received)
    const calls = spy.mock.calls.length
    return { pass: calls === times, message: () => `expected ${spyName(spy)} ${this.isNot ? 'not ' : ''}to be called ${times} times, but got ${calls} times` }
  },
  toHaveBeenCalledWith(received, ...args) {
    const spy = assertSpy(received)
    const pass = spy.mock.calls.some((call) => equals(call, args, this.customTesters))
    return {
      pass,
      message: () => `expected ${spyName(spy)} ${this.isNot ? 'not ' : ''}to be called with arguments: ${display(args)}\n\nNumber of calls: ${spy.mock.calls.length}`,
      actual: spy.mock.lastCall,
      expected: args,
    }
  },
  toHaveBeenLastCalledWith(received, ...args) {
    const spy = assertSpy(received)
    const pass = equals(spy.mock.lastCall, args, this.customTesters)
    return { pass, message: () => `expected last ${spyName(spy)} call ${this.isNot ? 'not ' : ''}to have been called with ${display(args)}`, actual: spy.mock.lastCall, expected: args }
  },
  toHaveBeenNthCalledWith(received, n: number, ...args) {
    const spy = assertSpy(received)
    const call = spy.mock.calls[n - 1]
    const pass = equals(call, args, this.customTesters)
    return { pass, message: () => `expected ${ordinal(n)} ${spyName(spy)} call ${this.isNot ? 'not ' : ''}to have been called with ${display(args)}`, actual: call, expected: args }
  },
  toHaveReturned(received) {
    const spy = assertSpy(received)
    const pass = spy.mock.results.some((r) => r.type === 'return')
    return { pass, message: () => `expected ${spyName(spy)} ${this.isNot ? 'not ' : ''}to be successfully called at least once` }
  },
  toHaveReturnedWith(received, value) {
    const spy = assertSpy(received)
    const pass = spy.mock.results.some((r) => r.type === 'return' && equals(r.value, value, this.customTesters))
    return { pass, message: () => `expected ${spyName(spy)} ${this.isNot ? 'not ' : ''}to return with: ${display(value)} at least once` }
  },
}

// The aliases Jest and Vitest keep for compatibility.
matchers.toThrowError = matchers.toThrow!
matchers.toBeCalled = matchers.toHaveBeenCalled!
matchers.toBeCalledTimes = matchers.toHaveBeenCalledTimes!
matchers.toBeCalledWith = matchers.toHaveBeenCalledWith!
