import { describe, expect, it, vi } from 'vitest'
import { initTRPC, mergeRouters, StandardSchemaV1Error, TRPCError } from '../src/server/index.ts'
import { idFromString, number, object, string } from './helpers.ts'

const t = initTRPC.context<{ user?: { id: number; role: 'admin' | 'user' } }>().meta<{ requiresAdmin?: boolean }>().create()

describe('procedures and the caller', () => {
  it('runs a query with its input through createCaller', async () => {
    const router = t.router({ greet: t.procedure.input(object({ name: string })).query(({ input }) => `hello ${input.name}`) })
    expect(await router.createCaller({}).greet({ name: 'ana' })).toBe('hello ana')
  })

  it('passes the validator output, not the raw input, to the resolver', async () => {
    const router = t.router({ byId: t.procedure.input(idFromString).query(({ input }) => input.id + 1) })
    expect(await router.createCaller({}).byId({ id: '41' })).toBe(42)
  })

  it('rejects an invalid input with BAD_REQUEST, keeping the validator error as cause', async () => {
    const router = t.router({ byId: t.procedure.input(idFromString).query(({ input }) => input.id) })
    const error = await router.createCaller({}).byId({ id: 'x' }).catch((err: unknown) => err)
    expect(error).toBeInstanceOf(TRPCError)
    expect((error as TRPCError).code).toBe('BAD_REQUEST')
    expect((error as TRPCError).cause).toBeInstanceOf(StandardSchemaV1Error)
    expect(((error as TRPCError).cause as StandardSchemaV1Error).issues[0]?.message).toBe('id must be a numeric string')
  })

  it('accepts parse objects and plain functions as validators', async () => {
    const parseObject = { parse: (v: unknown) => String(v).toUpperCase() }
    const fn = (v: unknown) => {
      if (typeof v !== 'number') throw new Error('not a number')
      return v * 2
    }
    const router = t.router({
      upper: t.procedure.input(parseObject).query(({ input }) => input),
      double: t.procedure.input(fn).query(({ input }) => input),
    })
    const caller = router.createCaller({})
    expect(await caller.upper('abc' as never)).toBe('ABC')
    expect(await caller.double(4)).toBe(8)
    await expect(caller.double('4' as never)).rejects.toMatchObject({ code: 'BAD_REQUEST', message: 'not a number' })
  })

  it('merges chained object inputs', async () => {
    const withId = t.procedure.input(object({ id: number }))
    const router = t.router({ edit: withId.input(object({ title: string })).mutation(({ input }) => input) })
    expect(await router.createCaller({}).edit({ id: 1, title: 'hi' })).toEqual({ id: 1, title: 'hi' })
  })

  it('validates the output, failing with INTERNAL_SERVER_ERROR', async () => {
    const router = t.router({
      ok: t.procedure.output(number).query(() => 1),
      bad: t.procedure.output(number).query(() => 'one' as unknown as number),
    })
    const caller = router.createCaller({})
    expect(await caller.ok()).toBe(1)
    await expect(caller.bad()).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR', message: 'Output validation failed' })
  })

  it('turns anything thrown into a TRPCError, keeping the original as cause', async () => {
    const boom = new Error('db down')
    const router = t.router({ q: t.procedure.query(() => Promise.reject(boom)) })
    const error = (await router.createCaller({}).q().catch((err: unknown) => err)) as TRPCError
    expect(error).toBeInstanceOf(TRPCError)
    expect(error.code).toBe('INTERNAL_SERVER_ERROR')
    expect(error.message).toBe('db down')
    expect(error.cause).toBe(boom)
  })

  it('calls onError with the error, path, input and context', async () => {
    const onError = vi.fn()
    const router = t.router({ q: t.procedure.input(number).query(() => Promise.reject(new TRPCError({ code: 'CONFLICT' }))) })
    await router.createCaller({ user: { id: 1, role: 'user' } }, { onError }).q(5).catch(() => {})
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ path: 'q', input: 5, type: 'query', ctx: { user: { id: 1, role: 'user' } } }),
    )
    expect(onError.mock.calls[0]?.[0].error.code).toBe('CONFLICT')
  })

  it('accepts a context factory', async () => {
    const router = t.router({ who: t.procedure.query(({ ctx }) => ctx.user?.id) })
    expect(await router.createCaller(async () => ({ user: { id: 7, role: 'user' } })).who()).toBe(7)
  })
})

describe('middlewares', () => {
  const isAuthed = t.middleware(({ ctx, next }) => {
    if (!ctx.user) throw new TRPCError({ code: 'UNAUTHORIZED' })
    return next({ ctx: { user: ctx.user } })
  })
  const protectedProcedure = t.procedure.use(isAuthed)

  it('extends the context for what comes after', async () => {
    const router = t.router({ me: protectedProcedure.query(({ ctx }) => ctx.user.id) })
    expect(await router.createCaller({ user: { id: 3, role: 'user' } }).me()).toBe(3)
    await expect(router.createCaller({}).me()).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
  })

  it('runs as an onion, in the order they were added', async () => {
    const log: string[] = []
    const step = (name: string) =>
      t.middleware(async ({ next }) => {
        log.push(`${name} in`)
        const result = await next()
        log.push(`${name} out`)
        return result
      })
    const router = t.router({
      q: t.procedure
        .use(step('a'))
        .use(step('b'))
        .query(() => {
          log.push('resolver')
          return 1
        }),
    })
    await router.createCaller({}).q()
    expect(log).toEqual(['a in', 'b in', 'resolver', 'b out', 'a out'])
  })

  it('lets an outer middleware see a failure as a result', async () => {
    const results: unknown[] = []
    const router = t.router({
      q: t.procedure
        .use(async ({ next }) => {
          const result = await next()
          results.push(result.ok ? 'ok' : result.error.code)
          return result
        })
        .query(() => {
          throw new TRPCError({ code: 'FORBIDDEN' })
        }),
    })
    await expect(router.createCaller({}).q()).rejects.toMatchObject({ code: 'FORBIDDEN' })
    expect(results).toEqual(['FORBIDDEN'])
  })

  it('sees the parsed input when added after .input(), and the raw input always', async () => {
    const seen: unknown[] = []
    const router = t.router({
      q: t.procedure
        .input(idFromString)
        .use(async ({ input, getRawInput, next }) => {
          seen.push(input, await getRawInput())
          return next()
        })
        .query(({ input }) => input.id),
    })
    await router.createCaller({}).q({ id: '9' })
    expect(seen).toEqual([{ id: 9 }, { id: '9' }])
  })

  it('reads meta', async () => {
    const adminOnly = t.procedure.use(({ meta, ctx, next }) => {
      if (meta?.requiresAdmin && ctx.user?.role !== 'admin') throw new TRPCError({ code: 'FORBIDDEN' })
      return next()
    })
    const router = t.router({
      open: adminOnly.query(() => 'open'),
      admin: adminOnly.meta({ requiresAdmin: true }).query(() => 'admin'),
    })
    const caller = router.createCaller({ user: { id: 1, role: 'user' } })
    expect(await caller.open()).toBe('open')
    await expect(caller.admin()).rejects.toMatchObject({ code: 'FORBIDDEN' })
  })

  it('composes with unstable_pipe', async () => {
    const withRole = isAuthed.unstable_pipe(({ ctx, next }) => next({ ctx: { isAdmin: ctx.user.role === 'admin' } }))
    const router = t.router({ q: t.procedure.use(withRole).query(({ ctx }) => [ctx.user.id, ctx.isAdmin]) })
    expect(await router.createCaller({ user: { id: 2, role: 'admin' } }).q()).toEqual([2, true])
  })

  it('reports a middleware that forgot to return next()', async () => {
    const router = t.router({ q: t.procedure.use((async () => {}) as never).query(() => 1) })
    await expect(router.createCaller({}).q()).rejects.toMatchObject({ message: expect.stringMatching(/forget to `return next\(\)`/) })
  })

  it('lets a middleware replace the input', async () => {
    const router = t.router({ q: t.procedure.use(({ next }) => next({ input: 'replaced' })).query(({ input }) => input) })
    expect(await router.createCaller({}).q()).toBe('replaced')
  })
})

describe('routers', () => {
  it('nests routers and flattens procedures by path', () => {
    const post = t.router({ byId: t.procedure.query(() => 1), create: t.procedure.mutation(() => 2) })
    const app = t.router({ health: t.procedure.query(() => 'ok'), post })
    expect(Object.keys(app._def.procedures).sort()).toEqual(['health', 'post.byId', 'post.create'])
    expect(app._def.procedures['post.byId']).toBe(post.byId)
    expect(app._def.procedures['post.byId']?._def.type).toBe('query')
  })

  it('accepts plain nested objects as sub-routers', async () => {
    const app = t.router({ a: { b: { c: t.procedure.query(() => 'deep') } } })
    expect(await app.createCaller({}).a.b.c()).toBe('deep')
  })

  it('merges routers, and refuses duplicate paths', async () => {
    const users = t.router({ user: { list: t.procedure.query(() => ['ana']) } })
    const posts = t.router({ post: { list: t.procedure.query(() => ['hi']) } })
    const app = mergeRouters(users, posts)
    const caller = app.createCaller({})
    expect(await caller.user.list()).toEqual(['ana'])
    expect(await caller.post.list()).toEqual(['hi'])
    expect(() => mergeRouters(users, users)).toThrow('Duplicate key: user.list')
  })

  it('refuses reserved words', () => {
    expect(() => t.router({ then: t.procedure.query(() => 1) })).toThrow(/Reserved words/)
  })

  it('throws NOT_FOUND for an unknown path', async () => {
    const app = t.router({ a: t.procedure.query(() => 1) })
    await expect((app.createCaller({}) as any).nope()).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })

  it('makes procedures reusable: builders are immutable', async () => {
    const base = t.procedure.input(object({ id: number }))
    const a = base.query(({ input }) => input.id)
    const b = base.input(object({ name: string })).query(({ input }) => input.name)
    expect(base._def.inputs).toHaveLength(1)
    expect(a._def.inputs).toHaveLength(1)
    expect(b._def.inputs).toHaveLength(2)
  })

  it('returns a subscription iterable from the caller', async () => {
    const app = t.router({
      count: t.procedure.input(number).subscription(async function* ({ input }) {
        for (let i = 1; i <= input; i++) yield i
      }),
    })
    const values: number[] = []
    for await (const value of await app.createCaller({}).count(3)) values.push(value)
    expect(values).toEqual([1, 2, 3])
  })
})
