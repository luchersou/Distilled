import { describe, expect, it } from 'vitest'
import { z } from '../src/index.ts'

/** The issues of a failed parse, without messages, for compact assertions. */
function issues(schema: z.ZodType<any, any, any>, value: unknown) {
  const result = schema.safeParse(value)
  if (result.success) throw new Error(`expected ${JSON.stringify(value)} to fail`)
  return result.error.issues.map(({ message: _, ...issue }) => issue)
}

function messages(schema: z.ZodType<any, any, any>, value: unknown): string[] {
  const result = schema.safeParse(value)
  return result.success ? [] : result.error.issues.map((issue) => issue.message)
}

describe('type checks', () => {
  it('accepts values of the right type and returns them', () => {
    expect(z.string().parse('a')).toBe('a')
    expect(z.number().parse(1.5)).toBe(1.5)
    expect(z.bigint().parse(1n)).toBe(1n)
    expect(z.boolean().parse(false)).toBe(false)
    expect(z.null().parse(null)).toBe(null)
    expect(z.undefined().parse(undefined)).toBe(undefined)
    expect(z.unknown().parse({ a: 1 })).toEqual({ a: 1 })
    const date = new Date()
    expect(z.date().parse(date)).toBe(date)
  })

  it('reports invalid_type with the expected type and a readable received type', () => {
    expect(issues(z.string(), 1)).toEqual([{ code: 'invalid_type', expected: 'string', path: [] }])
    expect(messages(z.string(), 1)).toEqual(['Invalid input: expected string, received number'])
    expect(messages(z.string(), null)).toEqual(['Invalid input: expected string, received null'])
    expect(messages(z.string(), [])).toEqual(['Invalid input: expected string, received array'])
    expect(messages(z.string(), new Map())).toEqual(['Invalid input: expected string, received Map'])
  })

  it('rejects NaN, Infinity and invalid dates', () => {
    expect(messages(z.number(), Number.NaN)).toEqual(['Invalid input: expected number, received NaN'])
    expect(messages(z.number(), Infinity)).toEqual(['Invalid input: expected number, received Infinity'])
    expect(z.date().safeParse(new Date('nope')).success).toBe(false)
  })

  it('never accepts anything', () => {
    expect(z.never().safeParse(undefined).success).toBe(false)
  })

  it('throws a ZodError from parse and returns it from safeParse', () => {
    expect(() => z.string().parse(1)).toThrow(z.ZodError)
    const result = z.string().safeParse(1)
    expect(result.success).toBe(false)
    expect(result.error).toBeInstanceOf(z.ZodError)
  })
})

describe('literals and enums', () => {
  it('accepts only the literal value', () => {
    expect(z.literal('a').parse('a')).toBe('a')
    expect(issues(z.literal('a'), 'b')).toEqual([{ code: 'invalid_value', values: ['a'], path: [] }])
    expect(messages(z.literal('a'), 'b')).toEqual(['Invalid input: expected "a"'])
    expect(z.literal([1, 2]).parse(2)).toBe(2)
  })

  it('accepts one of the enum options and exposes them', () => {
    const Role = z.enum(['admin', 'user'])
    expect(Role.parse('admin')).toBe('admin')
    expect(Role.enum.user).toBe('user')
    expect(Role.options).toEqual(['admin', 'user'])
    expect(messages(Role, 'guest')).toEqual(['Invalid option: expected one of "admin"|"user"'])
  })
})

describe('string checks', () => {
  it('checks the length', () => {
    expect(messages(z.string().min(3), 'ab')).toEqual(['Too small: expected string to have >=3 characters'])
    expect(messages(z.string().max(2), 'abc')).toEqual(['Too big: expected string to have <=2 characters'])
    expect(messages(z.string().length(2), 'abc')).toEqual(['Too big: expected string to have exactly 2 characters'])
    expect(messages(z.string().nonempty(), '')).toEqual(['Too small: expected string to have >=1 characters'])
  })

  it('checks formats', () => {
    expect(z.email().parse('ada@example.com')).toBe('ada@example.com')
    expect(issues(z.email(), 'ada@')).toMatchObject([{ code: 'invalid_format', format: 'email' }])
    expect(messages(z.email(), 'ada@')).toEqual(['Invalid email address'])
    expect(z.url().safeParse('https://example.com/a?b=1').success).toBe(true)
    expect(messages(z.url(), 'not a url')).toEqual(['Invalid URL'])
    expect(z.uuid().safeParse('123e4567-e89b-12d3-a456-426614174000').success).toBe(true)
    expect(messages(z.uuid(), '123')).toEqual(['Invalid UUID'])
    expect(messages(z.string().regex(/^\d+$/), 'a1')).toEqual(['Invalid string: must match pattern /^\\d+$/'])
    expect(messages(z.string().startsWith('a'), 'ba')).toEqual(['Invalid string: must start with "a"'])
    expect(messages(z.string().endsWith('a'), 'ab')).toEqual(['Invalid string: must end with "a"'])
    expect(messages(z.string().includes('x'), 'ab')).toEqual(['Invalid string: must include "x"'])
  })

  it('runs every check and reports every failure', () => {
    expect(messages(z.string().min(10).email(), 'ada@')).toEqual([
      'Too small: expected string to have >=10 characters',
      'Invalid email address',
    ])
  })

  it('skips the checks when the type is wrong', () => {
    expect(messages(z.string().min(10).email(), 42)).toEqual(['Invalid input: expected string, received number'])
  })

  it('stops at a check created with abort: true', () => {
    expect(messages(z.string().min(10, { abort: true }).email(), 'ada@')).toHaveLength(1)
  })

  it('overwrites the value in order: trim runs before min', () => {
    const schema = z.string().trim().toLowerCase().min(1)
    expect(schema.parse('  ADA ')).toBe('ada')
    expect(schema.safeParse('   ').success).toBe(false)
  })

  it('returns a new schema from every method and leaves the original unchanged', () => {
    const base = z.string()
    const short = base.max(2)
    expect(short).not.toBe(base)
    expect(base.parse('abc')).toBe('abc')
    expect(short.safeParse('abc').success).toBe(false)
  })
})

describe('number checks', () => {
  it('checks bounds, inclusive and exclusive', () => {
    expect(messages(z.number().min(5), 4)).toEqual(['Too small: expected number to be >=5'])
    expect(messages(z.number().gt(5), 5)).toEqual(['Too small: expected number to be >5'])
    expect(messages(z.number().max(5), 6)).toEqual(['Too big: expected number to be <=5'])
    expect(messages(z.number().positive(), 0)).toEqual(['Too small: expected number to be >0'])
    expect(z.number().nonnegative().parse(0)).toBe(0)
    expect(messages(z.bigint().max(10n), 11n)).toEqual(['Too big: expected bigint to be <=10'])
  })

  it('treats int as a type check', () => {
    expect(z.int().parse(3)).toBe(3)
    expect(issues(z.int(), 1.5)).toEqual([{ code: 'invalid_type', expected: 'int', path: [] }])
    // invalid_type aborts: the remaining checks do not run on 1.5
    expect(messages(z.number().int().min(10), 1.5)).toHaveLength(1)
  })

  it('checks multiples', () => {
    expect(messages(z.number().multipleOf(5), 7)).toEqual(['Invalid number: must be a multiple of 5'])
  })
})

describe('coercion', () => {
  it('converts the input with the JavaScript constructor first', () => {
    expect(z.coerce.number().parse('42')).toBe(42)
    expect(z.coerce.string().parse(42)).toBe('42')
    expect(z.coerce.boolean().parse('false')).toBe(true) // any non-empty string is truthy
    expect(z.coerce.bigint().parse('10')).toBe(10n)
    expect(z.coerce.date().parse('2026-01-01T00:00:00Z')).toEqual(new Date('2026-01-01T00:00:00Z'))
  })

  it('still validates after converting', () => {
    expect(messages(z.coerce.number(), 'abc')).toEqual(['Invalid input: expected number, received NaN'])
    expect(z.coerce.bigint().safeParse('abc').success).toBe(false)
    expect(z.coerce.number().min(10).safeParse('5').success).toBe(false)
  })
})
