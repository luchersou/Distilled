import { describe, expect, it } from 'vitest'
import { createExpect } from '../src/index.ts'
import { equals } from '../src/expect/jest-utils.ts'
import { display } from '../src/utils/display.ts'
import { diff } from '../src/utils/diff.ts'
import { processError } from '../src/utils/error.ts'
import { prettyFormat } from '../src/utils/pretty-format.ts'
import './helpers.ts'

// The model's expect, as `m`, next to the real one.
const m = createExpect()

/** The message the model's assertion fails with. */
function failure(assertion: () => unknown): string {
  try {
    assertion()
  } catch (error) {
    return (error as Error).message
  }
  throw new Error('the assertion passed')
}

/** The diff the reporter would print for it. */
function diffOf(assertion: () => unknown): string | undefined {
  try {
    assertion()
  } catch (error) {
    return processError(error).diff
  }
  throw new Error('the assertion passed')
}

class User {
  name: string
  constructor(name: string) {
    this.name = name
  }
}

describe('equality', () => {
  it('toEqual ignores undefined properties and classes; toStrictEqual does not', () => {
    expect(equals({ a: 1, b: undefined }, { a: 1 })).toBe(true)
    expect(equals({ a: 1, b: undefined }, { a: 1 }, [], true)).toBe(false)
    expect(equals(new User('Ada'), { name: 'Ada' })).toBe(true)
    expect(equals(new User('Ada'), { name: 'Ada' }, [], true)).toBe(false)
  })

  it('compares dates, regexps, maps, sets, errors and cycles', () => {
    expect(equals(new Date(0), new Date(0))).toBe(true)
    expect(equals(/a/g, /a/i)).toBe(false)
    expect(equals(new Map([[{ k: 1 }, 'v']]), new Map([[{ k: 1 }, 'v']]))).toBe(true)
    expect(equals(new Set([1, { a: 2 }]), new Set([{ a: 2 }, 1]))).toBe(true)
    expect(equals(new Error('x'), new Error('x'))).toBe(true)
    expect(equals([1, 2], { 0: 1, 1: 2 })).toBe(false)
    const a: any = { name: 'a' }
    a.self = a
    const b: any = { name: 'a' }
    b.self = b
    expect(equals(a, b)).toBe(true)
  })

  it('asymmetric matchers decide for themselves, anywhere in the value', () => {
    m({ id: 7, name: 'Ada', tags: ['x', 'y'], at: new Date() }).toEqual({
      id: m.any(Number),
      name: m.stringMatching(/^A/),
      tags: m.arrayContaining(['y']),
      at: m.anything(),
    })
    m({ a: 1, b: 2 }).toEqual(m.objectContaining({ a: 1 }))
    m('hello world').toEqual(m.not.stringContaining('bye'))
    m(0.1 + 0.2).toEqual(m.closeTo(0.3, 5))
    expect(failure(() => m({ id: '7' }).toEqual({ id: m.any(Number) }))).toBe("expected { id: '7' } to deeply equal { id: Any<Number> }")
  })

  it('toMatchObject accepts a subset, recursively', () => {
    m({ user: { name: 'Ada', age: 36 }, ok: true }).toMatchObject({ user: { name: 'Ada' } })
    m([{ a: 1, b: 2 }]).toMatchObject([{ a: 1 }])
    expect(failure(() => m([{ a: 1 }, { a: 2 }]).toMatchObject([{ a: 1 }]))).toMatch(/to match object/)
  })
})

describe('matchers', () => {
  it('reads like Chai, with .not', () => {
    expect(failure(() => m(1).toBe(2))).toBe('expected 1 to be 2 // Object.is equality')
    expect(failure(() => m(1).not.toBe(1))).toBe('expected 1 not to be 1 // Object.is equality')
    expect(failure(() => m([1, 2]).toContain(3))).toBe('expected [ 1, 2 ] to include 3')
    expect(failure(() => m('abc').toHaveLength(2))).toBe("expected 'abc' to have a length of 2 but got 3")
    expect(failure(() => m({ a: { b: 1 } }).toHaveProperty('a.c'))).toBe('expected { a: { b: 1 } } to have property "a.c"')
    expect(failure(() => m(undefined).toBeDefined())).toBe('expected undefined to be defined')
    expect(failure(() => m(0.1 + 0.2).not.toBeCloseTo(0.3))).toMatch(/^expected 0.30000000000000004 not to be close to 0.3/)
  })

  it('suggests toStrictEqual when toBe fails on equal shapes', () => {
    expect(failure(() => m({ a: 1 }).toBe({ a: 1 }))).toBe(
      'expected { a: 1 } to be { a: 1 } // Object.is equality\n\nIf it should pass with deep equality, replace "toBe" with "toStrictEqual"',
    )
  })

  it('numbers, strings, types', () => {
    m(3).toBeGreaterThan(2)
    m(3).toBeLessThanOrEqual(3)
    m(NaN).toBeNaN()
    m('team').toMatch(/ea/)
    m('team').not.toMatch('I')
    m(new User('x')).toBeInstanceOf(User)
    m(1n).toBeTypeOf('bigint')
    m(4).toSatisfy((n: number) => n % 2 === 0)
    m([{ a: 1 }]).toContainEqual({ a: 1 })
    m({ a: [{ b: 2 }] }).toHaveProperty(['a', 0, 'b'], 2)
  })

  it('toThrow: any error, a message part, a pattern, a class, an exact message', () => {
    const fail = () => {
      throw new RangeError('out of range: 150')
    }
    m(fail).toThrow()
    m(fail).toThrow('out of range')
    m(fail).toThrow(/\d+$/)
    m(fail).toThrow(RangeError)
    m(fail).toThrow(new Error('out of range: 150'))
    m(() => {}).not.toThrow()
    expect(failure(() => m(fail).toThrow(TypeError))).toBe("expected error to be instance of TypeError but got 'out of range: 150'")
    expect(failure(() => m(() => {}).toThrow())).toBe("expected function to throw an error, but it didn't")
  })

  it('resolves and rejects', async () => {
    await m(Promise.resolve({ ok: true })).resolves.toEqual({ ok: true })
    await m(Promise.reject(new Error('nope'))).rejects.toThrow('nope')
    await m(async () => {
      throw new Error('called')
    }).rejects.toThrow('called')
    await expect(m(Promise.reject(new Error('x'))).resolves.toBe(1)).rejects.toThrow('promise rejected "Error: x" instead of resolving')
    await expect(m(Promise.resolve(1)).rejects.toBe(1)).rejects.toThrow('promise resolved "1" instead of rejecting')
    expect(() => m(1).resolves.toBe(1)).toThrow("You must provide a Promise to expect() when using .resolves, not 'number'.")
  })

  it('expect.extend: custom matchers, usable asymmetrically too', () => {
    m.extend({
      toBeEven(received: number) {
        return { pass: received % 2 === 0, message: () => `expected ${received} ${this.isNot ? 'not ' : ''}to be even` }
      },
    })
    m(4).toBeEven()
    m(3).not.toBeEven()
    expect(failure(() => m(3).toBeEven())).toBe('expected 3 to be even')
    m({ count: 2 }).toEqual({ count: m.toBeEven() })
    m({ count: 3 }).toEqual({ count: m.not.toBeEven() })
  })

  it('expect.addEqualityTesters changes what equal means', () => {
    const e = createExpect()
    const caseInsensitive = (a: unknown, b: unknown) => (typeof a === 'string' && typeof b === 'string' ? a.toLowerCase() === b.toLowerCase() : undefined)
    e.addEqualityTesters([caseInsensitive])
    e({ name: 'ADA' }).toEqual({ name: 'ada' })
  })

  it('counts assertions in its state', () => {
    const e = createExpect()
    e(1).toBe(1)
    e(2).not.toBe(1)
    expect(e.getState().assertionCalls).toBe(2)
  })

  it('the stack starts at the line that called expect', () => {
    let stack = ''
    try {
      m(1).toBe(2)
    } catch (error) {
      stack = (error as Error).stack!
    }
    expect(stack.split('\n')[1]).toContain('expect.test.ts')
  })
})

describe('printing values', () => {
  it('on one line for messages, cut short when long', () => {
    expect(display({ a: 'x', b: [1, 2] })).toBe("{ a: 'x', b: [ 1, 2 ] }")
    expect(display(new Map([['k', 1]]))).toBe("Map{ 'k' => 1 }")
    expect(display(Array.from({ length: 30 }, (_, i) => i))).toBe('[ 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, …(17) ]')
    expect(display(-0)).toBe('-0')
    expect(display(function named() {})).toBe('[Function named]')
  })

  it('over lines for snapshots: sorted keys, trailing commas, class names', () => {
    expect(prettyFormat({ b: [1, 'two'], a: new User('Ada'), m: new Set([1]) })).toBe(
      ['{', '  "a": User {', '    "name": "Ada",', '  },', '  "b": [', '    1,', '    "two",', '  ],', '  "m": Set {', '    1,', '  },', '}'].join('\n'),
    )
    expect(prettyFormat({ a: [] }, { min: true })).toBe('{"a": []}')
    const cycle: any = { name: 'c' }
    cycle.self = cycle
    expect(prettyFormat(cycle)).toBe('{\n  "name": "c",\n  "self": [Circular],\n}')
  })
})

describe('diffs', () => {
  it('shows the lines that differ between expected and received', () => {
    expect(diffOf(() => m({ user: 'Ada', total: 90 }).toEqual({ user: 'Ada', total: 80 }))).toBe(
      ['- Expected', '+ Received', '', '  {', '-   "total": 80,', '+   "total": 90,', '    "user": "Ada",', '  }'].join('\n'),
    )
  })

  it('matched asymmetric matchers are not reported as differences', () => {
    const text = diffOf(() => m({ id: 1, name: 'Bob' }).toEqual({ id: m.any(Number), name: 'Ada' }))!
    expect(text).toContain('    "id": 1,')
    expect(text).not.toContain('Any<Number>')
  })

  it('strings are compared line by line, as they are', () => {
    expect(diff('a\nb\nc', 'a\nB\nc')).toBe('- Expected\n+ Received\n\n  a\n- b\n+ B\n  c')
    expect(diff({ a: 1 }, { a: 1 })).toBe('Compared values have no visual difference.')
  })

  it('no diff under .not', () => {
    expect(diffOf(() => m(1).not.toBe(1))).toBeUndefined()
  })
})
