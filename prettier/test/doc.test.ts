import { describe, expect, it } from 'vitest'
import {
  conditionalGroup,
  fill,
  group,
  hardline,
  ifBreak,
  indent,
  indentIfBreak,
  join,
  line,
  lineSuffix,
  softline,
  type Doc,
} from '../src/document/builders.ts'
import { printDocToString } from '../src/document/printer.ts'
import { printDocToDebug } from '../src/document/debug.ts'
import { willBreak } from '../src/document/utils.ts'

const print = (doc: Doc, printWidth = 20) => printDocToString(doc, { printWidth, tabWidth: 2, useTabs: false })

/** `[a, b, c]` as Prettier builds an array. */
const array = (items: string[]) => group(['[', indent([softline, join([',', line], items)]), ifBreak(','), softline, ']'])

describe('the doc printer', () => {
  it('prints a group flat when it fits, broken when it does not', () => {
    expect(print(array(['1', '2', '3']))).toBe('[1, 2, 3]')
    expect(print(array(['alpha', 'beta', 'gamma', 'delta']))).toBe('[\n  alpha,\n  beta,\n  gamma,\n  delta,\n]')
  })

  it('breaks the outer group first; inner groups decide for themselves', () => {
    const doc = group(['[', indent([softline, join([',', line], ['"some long string"', 'x', array(['1', '2'])])]), softline, ']'])
    const nested = group(['[', indent([softline, join([',', line], ['"a long string"', array(['1', '2'])])]), softline, ']'])
    expect(print(nested)).toBe('[\n  "a long string",\n  [1, 2]\n]')
    expect(print(doc, 80)).toBe('["some long string", x, [1, 2]]')
  })

  it('counts the text after a group against it', () => {
    // `[1, 2]` fits in 10 columns, but not with what follows it on the line.
    expect(print([array(['1', '2']), ' + somethingLong'], 10)).toBe('[\n  1,\n  2,\n] + somethingLong')
  })

  it('breaks every group around a hard line', () => {
    const doc = group(['{', indent([line, 'a;', hardline, 'b;']), line, '}'])
    expect(willBreak(doc)).toBe(true)
    expect(print(doc, 80)).toBe('{\n  a;\n  b;\n}')
  })

  it('prints if-breaks and indent-if-breaks by the mode of another group', () => {
    const id = Symbol('lhs')
    const doc = (lhs: string) => group([group(lhs, { id }), ifBreak(' (broke)', ' (flat)', { groupId: id }), indentIfBreak([line, 'x'], { groupId: id })])
    expect(print(doc('short'))).toBe('short (flat) x')
    expect(print(group([group(['a', line, 'b'], { id, shouldBreak: true }), indentIfBreak([hardline, 'x'], { groupId: id })]))).toBe('a\nb\n  x')
  })

  it('fills a line with as many items as fit', () => {
    const numbers = Array.from({ length: 12 }, (_, i) => String(i * 11))
    const parts = numbers.flatMap((n, i): Doc[] => (i < numbers.length - 1 ? [[n, ','], line] : [n]))
    expect(print(fill(parts))).toBe('0, 11, 22, 33, 44,\n55, 66, 77, 88, 99,\n110, 121')
  })

  it('picks the first state of a conditional group that fits', () => {
    const states = (body: string) => conditionalGroup(['call(a, b)', ['call(', body, ')'], 'call(\n  a,\n  b\n)'])
    expect(print(states('x'), 80)).toBe('call(a, b)')
    expect(print(group(['const x = ', states('ok')]), 18)).toBe('const x = call(ok)')
    expect(print(group(['const x = ', states('a much longer body')]), 18)).toBe('const x = call(\n  a,\n  b\n)')
  })

  it('keeps a line suffix at the end of its line', () => {
    const doc = ['a;', lineSuffix(' // comment'), ' b;', hardline, 'c;']
    expect(print(doc, 80)).toBe('a; b; // comment\nc;')
  })

  it('trims trailing whitespace before a newline', () => {
    expect(print(['a  ', hardline, 'b'])).toBe('a\nb')
  })

  it('shows a doc as builder calls', () => {
    expect(printDocToDebug(array(['1', '2']))).toBe(
      'group(["[", indent([softline, ["1", [",", line], "2"]]), ifBreak(",", ""), softline, "]"])',
    )
    expect(printDocToDebug(['a', hardline, 'b'])).toBe('["a", hardline, "b"]')
  })
})
