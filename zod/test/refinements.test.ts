import { describe, expect, it } from 'vitest'
import { z } from '../src/index.ts'

describe('refine and superRefine', () => {
  it('adds a custom issue when the predicate is falsy', () => {
    const even = z.number().refine((n) => n % 2 === 0, 'Must be even')
    expect(even.parse(2)).toBe(2)
    expect(even.safeParse(3).error?.issues).toEqual([{ code: 'custom', path: [], message: 'Must be even' }])
  })

  it('reports at a custom path, for rules across fields', () => {
    const Signup = z
      .object({ password: z.string(), confirm: z.string() })
      .refine((data) => data.password === data.confirm, { error: 'Passwords do not match', path: ['confirm'] })
    expect(Signup.safeParse({ password: 'a', confirm: 'b' }).error?.issues[0]).toMatchObject({
      path: ['confirm'],
      message: 'Passwords do not match',
    })
  })

  it('does not run on an object whose properties failed', () => {
    let called = false
    const schema = z.object({ a: z.string() }).refine(() => (called = true))
    schema.safeParse({ a: 1 })
    expect(called).toBe(false)
  })

  it('can add several issues with superRefine', () => {
    const schema = z.array(z.string()).superRefine((items, ctx) => {
      if (items.length > 2) ctx.addIssue({ code: 'too_big', origin: 'array', maximum: 2, inclusive: true })
      if (new Set(items).size !== items.length) ctx.addIssue('No duplicates')
    })
    expect(schema.safeParse(['a', 'a', 'b']).error?.issues.map((issue) => issue.message)).toEqual([
      'Too big: expected array to have <=2 items',
      'No duplicates',
    ])
  })
})

describe('transforms and pipes', () => {
  it('transform changes the output after validation', () => {
    const length = z.string().transform((s) => s.length)
    expect(length.parse('abc')).toBe(3)
    expect(length.safeParse(1).success).toBe(false)
  })

  it('a transform can fail by adding an issue', () => {
    const toNumber = z.string().transform((s, ctx) => {
      const n = Number(s)
      if (Number.isNaN(n)) {
        ctx.addIssue('Not a number')
        return z.NEVER
      }
      return n
    })
    expect(toNumber.parse('12')).toBe(12)
    expect(toNumber.safeParse('x').error?.issues[0]?.message).toBe('Not a number')
  })

  it('pipe feeds the output of one schema into another', () => {
    const schema = z.string().transform((s) => s.length).pipe(z.number().min(3))
    expect(schema.parse('abcd')).toBe(4)
    expect(schema.safeParse('ab').error?.issues[0]?.message).toBe('Too small: expected number to be >=3')
  })

  it('pipe stops at the first schema that fails', () => {
    let called = false
    const schema = z.string().pipe(z.transform(() => (called = true)))
    schema.safeParse(1)
    expect(called).toBe(false)
  })

  it('preprocess changes the input before validation', () => {
    const schema = z.preprocess((input) => (typeof input === 'string' ? input.split(',') : input), z.array(z.string()))
    expect(schema.parse('a,b')).toEqual(['a', 'b'])
  })

  it('refinements after a transform see the transformed value', () => {
    const schema = z
      .string()
      .transform((s) => s.length)
      .refine((n) => n > 1)
    expect(schema.safeParse('a').success).toBe(false)
    expect(schema.parse('ab')).toBe(2)
  })
})

describe('catch', () => {
  it('replaces a failure with a fallback value', () => {
    expect(z.number().catch(0).parse('x')).toBe(0)
    expect(z.number().catch(0).parse(5)).toBe(5)
  })

  it('passes the error and the input to a fallback function', () => {
    const schema = z.number().catch(({ error, input }) => {
      expect(error.issues[0]?.code).toBe('invalid_type')
      return String(input).length
    })
    expect(schema.parse('abc')).toBe(3)
  })
})

describe('async', () => {
  const taken = new Set(['ada'])
  const Username = z.string().refine(async (name) => !taken.has(name), 'Username taken')

  it('parseAsync awaits async refinements', async () => {
    await expect(Username.parseAsync('bob')).resolves.toBe('bob')
    const result = await Username.safeParseAsync('ada')
    expect(result.error?.issues[0]?.message).toBe('Username taken')
  })

  it('parse throws ZodAsyncError when it meets a Promise', () => {
    expect(() => Username.parse('bob')).toThrow(z.ZodAsyncError)
    expect(() => z.string().transform(async (s) => s).parse('a')).toThrow(z.ZodAsyncError)
  })

  it('async children run concurrently and keep their paths', async () => {
    const schema = z.object({ users: z.array(Username) })
    const result = await schema.safeParseAsync({ users: ['bob', 'ada'] })
    expect(result.error?.issues[0]?.path).toEqual(['users', 1])
  })

  it('async checks run in order after sync ones', async () => {
    const order: string[] = []
    const schema = z
      .string()
      .refine(async () => order.push('first'))
      .refine(() => order.push('second'))
    await schema.parseAsync('a')
    expect(order).toEqual(['first', 'second'])
  })
})

describe('custom and instanceof', () => {
  it('validates with a predicate', () => {
    const schema = z.custom<`${number}px`>((value) => typeof value === 'string' && /^\d+px$/.test(value))
    expect(schema.parse('10px')).toBe('10px')
    expect(schema.safeParse('10').success).toBe(false)
  })

  it('checks the class of a value', () => {
    expect(z.instanceof(URL).parse(new URL('https://a.b'))).toBeInstanceOf(URL)
    expect(z.instanceof(URL).safeParse('https://a.b').error?.issues[0]?.message).toBe('Input not instance of URL')
  })
})

describe('brand', () => {
  it('changes nothing at runtime', () => {
    expect(z.string().brand<'UserId'>().parse('u1')).toBe('u1')
  })
})
