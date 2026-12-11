/**
 * The snapshot matchers: thin, since SnapshotState makes the decision. They
 * find the state of the running file and the full name of the running test
 * in the matcher state, which the test runner fills in before each test
 * (Vitest's integrations/snapshot/chai.ts).
 */
import type { RawMatcherFn } from '../expect/matchers.ts'
import { findCallSite } from './inline.ts'
import type { SnapshotState } from './state.ts'

interface SnapshotMatcherState {
  isNot: boolean
  snapshotState?: SnapshotState
  currentTestName?: string
  testPath?: string
}

function getSnapshotState(state: SnapshotMatcherState, name: string): SnapshotState {
  if (state.isNot) throw new Error(`${name} cannot be used with "not"`)
  if (!state.snapshotState || !state.currentTestName) throw new Error(`${name} can only be called inside a test`)
  return state.snapshotState
}

function result(match: ReturnType<SnapshotState['match']>) {
  return {
    pass: match.pass,
    message: () =>
      match.expected === undefined
        ? `Snapshot \`${match.key}\` is missing, and snapshots are not written with --update=none (as in CI)`
        : `Snapshot \`${match.key}\` mismatched`,
    // Both are text already: the diff compares the stored text with the new.
    ...(match.expected !== undefined ? { actual: match.actual, expected: match.expected } : {}),
  }
}

function thrownMessage(received: unknown, promise: string): string {
  if (promise === 'rejects') return (received as Error)?.message ?? String(received)
  try {
    ;(received as () => unknown)()
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
  throw new Error('Received function did not throw')
}

export const snapshotMatchers: Record<string, RawMatcherFn> = {
  toMatchSnapshot(received, hint?: string) {
    const state = getSnapshotState(this as SnapshotMatcherState, 'toMatchSnapshot')
    const testName = hint ? `${this.currentTestName}: ${hint}` : this.currentTestName!
    return result(state.match({ testName, received, isInline: false }))
  },
  toMatchInlineSnapshot(received, inlineSnapshot?: string) {
    const state = getSnapshotState(this as SnapshotMatcherState, 'toMatchInlineSnapshot')
    const location = findCallSite(new Error().stack ?? '', this.testPath!)
    return result(state.match({ testName: this.currentTestName!, received, isInline: true, inlineSnapshot, ...(location ? { location } : {}) }))
  },
  toThrowErrorMatchingSnapshot(received, hint?: string) {
    const state = getSnapshotState(this as SnapshotMatcherState, 'toThrowErrorMatchingSnapshot')
    const testName = hint ? `${this.currentTestName}: ${hint}` : this.currentTestName!
    return result(state.match({ testName, received: thrownMessage(received, this.promise), isInline: false }))
  },
}
