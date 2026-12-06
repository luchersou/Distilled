import { describe, expectTypeOf, it } from 'vitest'
import { z } from '../src/index.ts'

describe('z.infer', () => {
  it('infers primitives', () => {
    expectTypeOf<z.infer<ReturnType<typeof z.string>>>().toEqualTypeOf<string>()
    expectTypeOf(z.number().parse(1)).toEqualTypeOf<number>()
    expectTypeOf(z.literal('a').parse('a')).toEqualTypeOf<'a'>()
    expectTypeOf(z.enum(['a', 'b']).parse('a')).toEqualTypeOf<'a' | 'b'>()
    expectTypeOf(z.null().parse(null)).toEqualTypeOf<null>()
  })

  it('makes keys optional only when the schema may produce undefined', () => {
    const User = z.object({
      name: z.string(),
      nickname: z.string().optional(),
      bio: z.string().nullable(),
      role: z.enum(['admin', 'user']).default('user'),
    })
    expectTypeOf<z.infer<typeof User>>().toEqualTypeOf<{
      name: string
      nickname?: string | undefined
      bio: string | null
      role: 'admin' | 'user'
    }>()
    // a default makes the key optional in the input only
    expectTypeOf<z.input<typeof User>>().toEqualTypeOf<{
      name: string
      nickname?: string | undefined
      bio: string | null
      role?: 'admin' | 'user' | undefined
    }>()
  })

  it('infers containers', () => {
    expectTypeOf(z.array(z.string()).parse([])).toEqualTypeOf<string[]>()
    expectTypeOf(z.tuple([z.string(), z.number()]).parse([])).toEqualTypeOf<[string, number]>()
    expectTypeOf(z.record(z.string(), z.number()).parse({})).toEqualTypeOf<Record<string, number>>()
    expectTypeOf(z.record(z.enum(['a', 'b']), z.boolean()).parse({})).toEqualTypeOf<Record<'a' | 'b', boolean>>()
    expectTypeOf(z.object({ a: z.string() }).loose().parse({})).toEqualTypeOf<{ [key: string]: unknown; a: string }>()
  })

  it('infers unions and intersections', () => {
    expectTypeOf(z.union([z.string(), z.number()]).parse(1)).toEqualTypeOf<string | number>()
    expectTypeOf(z.string().or(z.number()).parse(1)).toEqualTypeOf<string | number>()
    const Shape = z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('circle'), radius: z.number() }),
      z.object({ kind: z.literal('square'), size: z.number() }),
    ])
    expectTypeOf(Shape.parse({})).toEqualTypeOf<{ kind: 'circle'; radius: number } | { kind: 'square'; size: number }>()
    const both = z.object({ a: z.string() }).and(z.object({ b: z.number() }))
    expectTypeOf(both.parse({})).toEqualTypeOf<{ a: string } & { b: number }>()
  })

  it('tracks input and output separately through transforms and pipes', () => {
    const length = z.string().transform((s) => s.length)
    expectTypeOf<z.input<typeof length>>().toEqualTypeOf<string>()
    expectTypeOf<z.output<typeof length>>().toEqualTypeOf<number>()
    const asyncLength = z.string().transform(async (s) => s.length)
    expectTypeOf<z.output<typeof asyncLength>>().toEqualTypeOf<number>()
    expectTypeOf(z.preprocess(String, z.string()).parse(1)).toEqualTypeOf<string>()
  })

  it('narrows the safeParse result', () => {
    const result = z.number().safeParse(1)
    if (result.success) expectTypeOf(result.data).toEqualTypeOf<number>()
    else expectTypeOf(result.error).toEqualTypeOf<z.ZodError<number>>()
  })
})

describe('schema helpers', () => {
  const User = z.object({ id: z.number(), name: z.string(), email: z.string() })

  it('keeps the subclass and its methods through chained calls', () => {
    expectTypeOf(z.string().min(1).trim()).toEqualTypeOf<z.ZodString>()
    expectTypeOf(z.number().refine((n) => n > 0)).toEqualTypeOf<z.ZodNumber>()
  })

  it('types pick, omit, extend and partial', () => {
    expectTypeOf<z.infer<ReturnType<typeof User.pick<{ id: true }>>>>().toEqualTypeOf<{ id: number }>()
    expectTypeOf(User.omit({ email: true }).parse({})).toEqualTypeOf<{ id: number; name: string }>()
    expectTypeOf(User.extend({ id: z.string() }).parse({})).toEqualTypeOf<{ name: string; email: string; id: string }>()
    expectTypeOf(User.partial().parse({})).toEqualTypeOf<{
      id?: number | undefined
      name?: string | undefined
      email?: string | undefined
    }>()
    expectTypeOf(User.keyof().parse('')).toEqualTypeOf<'id' | 'name' | 'email'>()
  })

  it('types the arguments of refine and transform from the output', () => {
    User.refine((user) => {
      expectTypeOf(user).toEqualTypeOf<{ id: number; name: string; email: string }>()
      return true
    })
    // @ts-expect-error: the default must match the output type
    z.number().default('1')
  })

  it('types the field names of flattenError', () => {
    const result = User.safeParse({})
    if (!result.success) {
      const { fieldErrors } = z.flattenError(result.error)
      expectTypeOf(fieldErrors.email).toEqualTypeOf<string[] | undefined>()
      // @ts-expect-error: not a field of User
      void fieldErrors.password
    }
  })
})

describe('brands', () => {
  it('makes a branded type that plain values cannot satisfy', () => {
    const UserId = z.string().brand<'UserId'>()
    type UserId = z.infer<typeof UserId>
    const takesId = (_id: UserId) => {}
    takesId(UserId.parse('u1'))
    // @ts-expect-error: a plain string is not a UserId
    takesId('u1')
  })
})

describe('recursive schemas', () => {
  it('infers a recursive object written with a getter', () => {
    const Category = z.object({
      name: z.string(),
      get children(): z.ZodArray<typeof Category> {
        return z.array(Category)
      },
    })
    type Category = z.infer<typeof Category>
    expectTypeOf<Category['name']>().toEqualTypeOf<string>()
    expectTypeOf<Category['children'][number]['children'][number]['name']>().toEqualTypeOf<string>()
  })
})

describe('Standard Schema', () => {
  it('exposes the output type through validate', () => {
    type Result = Awaited<ReturnType<ReturnType<typeof z.number>['~standard']['validate']>>
    expectTypeOf<Extract<Result, { value: unknown }>['value']>().toEqualTypeOf<number>()
  })
})
