import { describe, expect, it } from 'vitest'
import { z } from '../src/index.ts'

describe('unions', () => {
  it('returns the result of the first option that succeeds', () => {
    const schema = z.union([z.string().transform((s) => `string:${s}`), z.string()])
    expect(schema.parse('a')).toBe('string:a')
    expect(z.string().or(z.number()).parse(1)).toBe(1)
  })

  it('reports invalid_union with the issues of every option', () => {
    const received = 'Invalid input: expected'
    const result = z.union([z.string(), z.number()]).safeParse(true)
    expect(result.error?.issues).toEqual([
      {
        code: 'invalid_union',
        path: [],
        message: 'Invalid input',
        errors: [
          [{ code: 'invalid_type', expected: 'string', path: [], message: `${received} string, received boolean` }],
          [{ code: 'invalid_type', expected: 'number', path: [], message: `${received} number, received boolean` }],
        ],
      },
    ])
  })

  it('reports the issues of the only option that got past its type check', () => {
    const result = z.union([z.string().min(5), z.number()]).safeParse('ab')
    expect(result.error?.issues.map((issue) => issue.code)).toEqual(['too_small'])
  })

  it('makes an object key optional if any option is optional', () => {
    const schema = z.object({ a: z.union([z.string(), z.undefined()]) })
    expect(schema.parse({})).toEqual({})
  })
})

describe('discriminated unions', () => {
  const Shape = z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('circle'), radius: z.number() }),
    z.object({ kind: z.literal('square'), size: z.number() }),
  ])

  it('runs only the option selected by the discriminator', () => {
    expect(Shape.parse({ kind: 'square', size: 2 })).toEqual({ kind: 'square', size: 2 })
    // the errors are about the square, not "none of the options matched"
    expect(Shape.safeParse({ kind: 'square', radius: 2 }).error?.issues).toMatchObject([
      { code: 'invalid_type', path: ['size'] },
    ])
  })

  it('reports an unknown discriminator at its own path', () => {
    expect(Shape.safeParse({ kind: 'triangle' }).error?.issues).toEqual([
      {
        code: 'invalid_union',
        errors: [],
        note: 'No matching discriminator',
        discriminator: 'kind',
        path: ['kind'],
        message: 'Invalid input',
      },
    ])
  })

  it('throws on options without a literal discriminator', () => {
    const bad = z.discriminatedUnion('kind', [z.object({ kind: z.string() })])
    expect(() => bad.parse({ kind: 'a' })).toThrow('Invalid discriminated union option at index 0')
  })
})

describe('intersections', () => {
  it('merges the outputs of both sides', () => {
    const schema = z.intersection(z.object({ a: z.string() }), z.object({ b: z.number() }))
    expect(schema.parse({ a: 'x', b: 1, c: true })).toEqual({ a: 'x', b: 1 })
    expect(z.object({ a: z.string() }).and(z.object({ b: z.number() })).safeParse({ a: 'x' }).success).toBe(false)
  })

  it('throws when the two sides produce conflicting values', () => {
    const schema = z.intersection(
      z.object({ a: z.string().transform(() => 1) }),
      z.object({ a: z.string().transform(() => 2) }),
    )
    expect(() => schema.parse({ a: 'x' })).toThrow('Unmergeable intersection. Error path: ["a"]')
  })
})

describe('recursive schemas', () => {
  interface Category {
    name: string
    children: Category[]
  }

  const tree = { name: 'root', children: [{ name: 'leaf', children: [] }] }

  it('work with z.lazy', () => {
    const Category: z.ZodType<Category> = z.object({
      name: z.string(),
      children: z.array(z.lazy(() => Category)),
    })
    expect(Category.parse(tree)).toEqual(tree)
    expect(Category.safeParse({ name: 'root', children: [{ name: 1, children: [] }] }).error?.issues[0]?.path).toEqual([
      'children',
      0,
      'name',
    ])
  })

  it('work with a getter in the shape, read only when parsing', () => {
    const Category = z.object({
      name: z.string(),
      get children(): z.ZodArray<typeof Category> {
        return z.array(Category)
      },
    })
    expect(Category.parse(tree)).toEqual(tree)
    // shape helpers keep the getter instead of calling it
    expect(Category.extend({ id: z.number() }).safeParse({ ...tree, id: 1 }).success).toBe(true)
  })
})
