import { afterEach, describe, expect, it } from 'vitest'
import { z } from '../src/index.ts'

const firstMessage = (result: z.SafeParseResult<unknown>) => result.error?.issues[0]?.message

describe('error maps', () => {
  afterEach(() => {
    z.config({ customError: undefined })
  })

  it('takes a message string or a function on schemas and checks', () => {
    expect(firstMessage(z.string('Not a string').safeParse(1))).toBe('Not a string')
    expect(firstMessage(z.string().min(3, 'Too short').safeParse('a'))).toBe('Too short')
    const schema = z.string({ error: (issue) => (issue.input === undefined ? 'Required' : 'Not a string') })
    expect(firstMessage(schema.safeParse(undefined))).toBe('Required')
    expect(firstMessage(schema.safeParse(1))).toBe('Not a string')
  })

  it('consults maps from the most specific to the least', () => {
    z.config({ customError: () => 'from config' })
    const perCall = { error: () => 'from parse call' }
    const schemaMap = z.string({ error: () => 'from schema' })

    expect(firstMessage(schemaMap.min(3, 'from check').safeParse('a', perCall))).toBe('from check')
    expect(firstMessage(schemaMap.min(3).safeParse('a', perCall))).toBe('from schema')
    expect(firstMessage(z.string().min(3).safeParse('a', perCall))).toBe('from parse call')
    expect(firstMessage(z.string().min(3).safeParse('a'))).toBe('from config')
  })

  it('lets a map return undefined to defer to the next one', () => {
    z.config({ customError: (issue) => (issue.code === 'too_small' ? 'Too short!' : undefined) })
    expect(firstMessage(z.string().min(3).safeParse('a'))).toBe('Too short!')
    expect(firstMessage(z.string().safeParse(1))).toBe('Invalid input: expected string, received number')
  })

  it('does not apply a parent schema message to its children', () => {
    const schema = z.object({ name: z.string() }, 'Expected an object')
    expect(firstMessage(schema.safeParse(1))).toBe('Expected an object')
    expect(firstMessage(schema.safeParse({}))).toBe('Invalid input: expected string, received undefined')
  })

  it('can replace the locale', () => {
    const before = z.config().localeError
    z.config({ localeError: (issue) => (issue.code === 'invalid_type' ? `Esperado ${issue.expected}` : undefined) })
    try {
      expect(firstMessage(z.string().safeParse(1))).toBe('Esperado string')
    } finally {
      z.config({ localeError: before })
    }
  })
})

describe('issues', () => {
  it('omit the input unless reportInput is set', () => {
    expect(z.string().safeParse(1).error?.issues[0]).not.toHaveProperty('input')
    expect(z.string().safeParse(1, { reportInput: true }).error?.issues[0]).toHaveProperty('input', 1)
  })

  it('are serialized as the ZodError message', () => {
    const error = z.string().safeParse(1).error!
    expect(JSON.parse(error.message)).toEqual(error.issues)
    expect(error.name).toBe('ZodError')
  })
})

describe('formatting', () => {
  const Form = z.object({
    name: z.string().min(2),
    tags: z.array(z.string()),
    address: z.object({ city: z.string() }),
  })
  const error = Form.refine(() => false, 'Form is invalid').safeParse({
    name: 'A',
    tags: ['ok', 1],
    address: { city: 2 },
  }).error!

  it('flattenError groups messages by top-level key', () => {
    // the refinement did not run: properties failed
    expect(z.flattenError(error)).toEqual({
      formErrors: [],
      fieldErrors: {
        name: ['Too small: expected string to have >=2 characters'],
        tags: ['Invalid input: expected string, received number'],
        address: ['Invalid input: expected string, received number'],
      },
    })
    const formError = z.object({}).refine(() => false, 'Form is invalid').safeParse({}).error!
    expect(z.flattenError(formError).formErrors).toEqual(['Form is invalid'])
  })

  it('treeifyError mirrors the shape of the data', () => {
    const tree = z.treeifyError(error)
    expect(tree.properties?.name?.errors).toEqual(['Too small: expected string to have >=2 characters'])
    expect(tree.properties?.tags?.items?.[1]?.errors).toEqual(['Invalid input: expected string, received number'])
    expect(tree.properties?.address?.properties?.city?.errors).toHaveLength(1)
  })

  it('treeifyError places the issues of union options at their paths', () => {
    const schema = z.object({ id: z.union([z.string(), z.number()]) })
    const tree = z.treeifyError(schema.safeParse({ id: true }).error!)
    expect(tree.properties?.id?.errors).toEqual([
      'Invalid input: expected string, received boolean',
      'Invalid input: expected number, received boolean',
    ])
  })

  it('prettifyError lists one issue per line with its path', () => {
    expect(z.prettifyError(error)).toBe(
      [
        '✖ Too small: expected string to have >=2 characters',
        '  → at name',
        '✖ Invalid input: expected string, received number',
        '  → at tags[1]',
        '✖ Invalid input: expected string, received number',
        '  → at address.city',
      ].join('\n'),
    )
  })
})

describe('Standard Schema', () => {
  it('validates through the ~standard interface', async () => {
    const standard = z.object({ a: z.number() })['~standard']
    expect(standard.vendor).toBe('zod')
    expect(standard.validate({ a: 1 })).toEqual({ value: { a: 1 } })
    expect(standard.validate({ a: 'x' })).toMatchObject({ issues: [{ path: ['a'] }] })
  })

  it('falls back to async when the schema needs it', async () => {
    const standard = z.string().refine(async () => true)['~standard']
    await expect(standard.validate('a')).resolves.toEqual({ value: 'a' })
  })
})
