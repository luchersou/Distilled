import { describe, expect, it } from 'vitest'
import { z } from '../src/index.ts'

function paths(schema: z.ZodType<any, any, any>, value: unknown) {
  const result = schema.safeParse(value)
  if (result.success) throw new Error('expected failure')
  return result.error.issues.map((issue) => issue.path)
}

describe('objects', () => {
  const User = z.object({ name: z.string(), age: z.number().optional() })

  it('parses each property and builds a new object', () => {
    const input = { name: 'Ada', age: 36 }
    const output = User.parse(input)
    expect(output).toEqual(input)
    expect(output).not.toBe(input)
  })

  it('reports every bad property with its path', () => {
    expect(paths(User, { name: 1, age: 'x' })).toEqual([['name'], ['age']])
  })

  it('reports a missing required key as undefined', () => {
    expect(User.safeParse({}).error?.issues[0]).toMatchObject({
      code: 'invalid_type',
      path: ['name'],
      message: 'Invalid input: expected string, received undefined',
    })
  })

  it('leaves a missing optional key missing instead of adding key: undefined', () => {
    expect(User.parse({ name: 'Ada' })).not.toHaveProperty('age')
    expect(User.parse({ name: 'Ada', age: undefined })).toHaveProperty('age', undefined)
  })

  it('rejects non-objects', () => {
    expect(User.safeParse([]).error?.issues[0]?.message).toBe('Invalid input: expected object, received array')
    expect(User.safeParse(null).success).toBe(false)
  })

  it('builds paths through nested containers', () => {
    const Team = z.object({ members: z.array(z.object({ email: z.email() })) })
    const result = Team.safeParse({ members: [{ email: 'a@b.co' }, { email: 'bad' }] })
    expect(result.error?.issues[0]?.path).toEqual(['members', 1, 'email'])
  })

  describe('unknown keys', () => {
    const input = { name: 'Ada', extra: 1 }

    it('are dropped by default', () => {
      expect(User.parse(input)).toEqual({ name: 'Ada' })
    })

    it('are an error with strict()', () => {
      expect(User.strict().safeParse(input).error?.issues).toEqual([
        { code: 'unrecognized_keys', keys: ['extra'], path: [], message: 'Unrecognized key: "extra"' },
      ])
      expect(z.strictObject({}).safeParse({ a: 1, b: 2 }).error?.issues[0]?.message).toBe('Unrecognized keys: "a", "b"')
    })

    it('are kept with loose()', () => {
      expect(User.loose().parse(input)).toEqual(input)
      expect(z.looseObject({}).parse(input)).toEqual(input)
    })

    it('are validated with catchall()', () => {
      const schema = User.catchall(z.number())
      expect(schema.parse(input)).toEqual(input)
      expect(paths(schema, { name: 'Ada', extra: 'x' })).toEqual([['extra']])
    })
  })

  describe('shape helpers', () => {
    it('extend adds and overrides properties', () => {
      const Admin = User.extend({ role: z.literal('admin'), age: z.number() })
      expect(Admin.parse({ name: 'Ada', age: 1, role: 'admin' })).toEqual({ name: 'Ada', age: 1, role: 'admin' })
      expect(Admin.safeParse({ name: 'Ada', role: 'admin' }).success).toBe(false) // age is now required
    })

    it('pick and omit select properties', () => {
      expect(Object.keys(User.pick({ name: true }).shape)).toEqual(['name'])
      expect(Object.keys(User.omit({ name: true }).shape)).toEqual(['age'])
    })

    it('partial makes every property optional, required undoes it', () => {
      expect(User.partial().parse({})).toEqual({})
      // required() removes the layer partial() added: name is required again
      expect(User.partial().required().safeParse({ age: 1 }).success).toBe(false)
      expect(User.partial().required().parse({ name: 'Ada' })).toEqual({ name: 'Ada' })
    })

    it('keyof is an enum of the keys', () => {
      expect(User.keyof().options).toEqual(['name', 'age'])
    })
  })
})

describe('defaults', () => {
  it('fills in a missing value', () => {
    const schema = z.object({ tags: z.array(z.string()).default([]), role: z.string().default('user') })
    expect(schema.parse({})).toEqual({ tags: [], role: 'user' })
    expect(schema.parse({ role: 'admin', tags: ['a'] })).toEqual({ role: 'admin', tags: ['a'] })
  })

  it('returns a fresh copy of an object default every time', () => {
    const schema = z.array(z.string()).default([])
    expect(schema.parse(undefined)).not.toBe(schema.parse(undefined))
  })

  it('does not parse the default value', () => {
    // The default is an output value: it skips the schema, including its checks.
    expect(z.string().min(5).default('x').parse(undefined)).toBe('x')
  })

  it('still applies under optional()', () => {
    expect(z.string().default('x').optional().parse(undefined)).toBe('x')
  })
})

describe('arrays', () => {
  it('parses every element and reports each bad one by index', () => {
    expect(z.array(z.number()).parse([1, 2])).toEqual([1, 2])
    expect(paths(z.array(z.number()), [1, 'a', 'b'])).toEqual([[1], [2]])
  })

  it('checks the length', () => {
    expect(z.array(z.number()).min(1).safeParse([]).error?.issues[0]?.message).toBe(
      'Too small: expected array to have >=1 items',
    )
    expect(z.string().array().max(1).safeParse(['a', 'b']).success).toBe(false)
  })
})

describe('tuples', () => {
  const Point = z.tuple([z.number(), z.number(), z.string().optional()])

  it('parses each position with its own schema', () => {
    expect(Point.parse([1, 2, 'a'])).toEqual([1, 2, 'a'])
    expect(paths(Point, [1, 'x'])).toEqual([[1]])
  })

  it('allows leaving out trailing optional items, but no more and no less', () => {
    expect(Point.parse([1, 2])).toEqual([1, 2])
    expect(Point.safeParse([1]).error?.issues[0]).toMatchObject({ code: 'too_small', minimum: 2 })
    expect(Point.safeParse([1, 2, 'a', 4]).error?.issues[0]).toMatchObject({ code: 'too_big', maximum: 3 })
  })
})

describe('records', () => {
  it('validates every key and value', () => {
    const scores = z.record(z.string().min(2), z.number())
    expect(scores.parse({ ada: 1, bob: 2 })).toEqual({ ada: 1, bob: 2 })
    expect(paths(scores, { ada: 'x' })).toEqual([['ada']])
    expect(scores.safeParse({ a: 1 }).error?.issues[0]).toMatchObject({
      code: 'invalid_key',
      path: ['a'],
      message: 'Invalid key in record',
    })
  })

  it('is exhaustive when the keys come from an enum', () => {
    const flags = z.record(z.enum(['a', 'b']), z.boolean())
    expect(flags.parse({ a: true, b: false })).toEqual({ a: true, b: false })
    expect(paths(flags, { a: true })).toEqual([['b']])
    expect(flags.safeParse({ a: true, b: true, c: true }).error?.issues[0]).toMatchObject({
      code: 'unrecognized_keys',
      keys: ['c'],
    })
  })
})
