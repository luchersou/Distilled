/**
 * Errors leave the worker as plain data.
 *
 * A failed test runs in a worker thread; the reporter prints it in the main
 * thread. Only data crosses between them, so an error is turned into an
 * object of strings before it is sent, and its diff is computed here, while
 * the real `expected` and `actual` values still exist (Vitest's
 * `processError`).
 */
import { diff } from './diff.ts'

export interface SerializedError {
  name: string
  message: string
  stack?: string
  /** Set on assertion errors whose values are worth a diff. */
  diff?: string
}

export class AssertionError extends Error {
  override name = 'AssertionError'
  actual: unknown
  expected: unknown
  showDiff: boolean

  constructor(message: string, options: { actual?: unknown; expected?: unknown; showDiff?: boolean } = {}) {
    super(message)
    this.actual = options.actual
    this.expected = options.expected
    this.showDiff = options.showDiff ?? ('actual' in options && 'expected' in options)
  }
}

export function processError(error: unknown): SerializedError {
  if (!(error instanceof Error)) return { name: 'Error', message: `Unhandled value thrown: ${String(error)}` }
  const serialized: SerializedError = { name: error.name, message: error.message }
  if (error.stack) serialized.stack = error.stack
  if (error instanceof AssertionError && error.showDiff) {
    const text = diff(error.expected, error.actual)
    if (text) serialized.diff = text
  }
  return serialized
}
