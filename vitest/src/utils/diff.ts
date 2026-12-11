/**
 * The diff under a failed assertion:
 *
 *   - Expected
 *   + Received
 *
 *     {
 *   -   "total": 80,
 *   +   "total": 90,
 *     }
 *
 * Both values are printed with pretty-format, so the diff is a diff of
 * lines; strings are compared as they are. Lines common to both come from a
 * longest common subsequence: Jest and Vitest use Myers' algorithm, which
 * finds the same answer faster; the table below is the textbook version.
 */
import { c } from './colors.ts'
import { isAsymmetric } from './display.ts'
import { prettyFormat } from './pretty-format.ts'

type Op = { kind: ' ' | '-' | '+'; line: string }

export function diffLines(a: string[], b: string[]): Op[] {
  // lcs[i][j] = length of the longest common subsequence of a[i..] and b[j..].
  const lcs = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0))
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--)
      lcs[i]![j] = a[i] === b[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!)
  const ops: Op[] = []
  let i = 0
  let j = 0
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      ops.push({ kind: ' ', line: a[i++]! })
      j++
    } else if (j >= b.length || (i < a.length && lcs[i + 1]![j]! >= lcs[i]![j + 1]!)) {
      ops.push({ kind: '-', line: a[i++]! })
    } else {
      ops.push({ kind: '+', line: b[j++]! })
    }
  }
  return ops
}

/**
 * Where an asymmetric matcher in `expected` accepts the value in `actual`,
 * put the actual value in its place, so that `expect.any(Number)` next to
 * `42` is not reported as a difference: only the real mismatches remain.
 */
export function replaceAsymmetricMatchers(expected: unknown, actual: unknown): unknown {
  if (isAsymmetric(expected)) return expected.asymmetricMatch(actual) ? actual : expected
  if (Array.isArray(expected) && Array.isArray(actual))
    return expected.map((item, i) => (i < actual.length ? replaceAsymmetricMatchers(item, actual[i]) : item))
  if (isPlainObject(expected) && isPlainObject(actual)) {
    const result: Record<string, unknown> = {}
    for (const key of Object.keys(expected)) result[key] = key in actual ? replaceAsymmetricMatchers(expected[key], actual[key]) : expected[key]
    return result
  }
  return expected
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && Object.getPrototypeOf(value) === Object.prototype

/** The diff of two values, or `undefined` when there is nothing useful to show. */
export function diff(expected: unknown, actual: unknown): string | undefined {
  const bothStrings = typeof expected === 'string' && typeof actual === 'string'
  const a = bothStrings ? expected : prettyFormat(replaceAsymmetricMatchers(expected, actual))
  const b = bothStrings ? actual : prettyFormat(actual)
  if (a === b) return bothStrings ? undefined : 'Compared values have no visual difference.'
  const body = diffLines(a.split('\n'), b.split('\n')).map(({ kind, line }) =>
    kind === '-' ? c.green(`- ${line}`) : kind === '+' ? c.red(`+ ${line}`) : c.dim(`  ${line}`),
  )
  return `${c.green('- Expected')}\n${c.red('+ Received')}\n\n${body.join('\n')}`
}
