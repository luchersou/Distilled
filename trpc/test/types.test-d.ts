import { describe, expectTypeOf, it } from 'vitest'
import { createTRPCClient, httpBatchLink, httpSubscriptionLink, type TRPCClientError } from '../src/client/index.ts'
import {
  initTRPC,
  tracked,
  TRPCError,
  type inferRouterInputs,
  type inferRouterOutputs,
} from '../src/server/index.ts'
import { taggedJSON } from '../src/tagged-json.ts'
import { idFromString, number, object, string } from './helpers.ts'

const t = initTRPC.context<{ user: { id: number } | null }>().meta<{ public?: boolean }>().create()

const isAuthed = t.middleware(({ ctx, next }) => {
  if (!ctx.user) throw new TRPCError({ code: 'UNAUTHORIZED' })
  return next({ ctx: { user: ctx.user } })
})

const appRouter = t.router({
  post: {
    byId: t.procedure.input(idFromString).query(({ input }) => {
      expectTypeOf(input).toEqualTypeOf<{ id: number }>()
      return { id: input.id, title: 'x', createdAt: new Date() }
    }),
    create: t.procedure
      .use(isAuthed)
      .input(object({ title: string }))
      .mutation(({ ctx, input }) => {
        expectTypeOf(ctx.user).toEqualTypeOf<{ id: number }>()
        expectTypeOf(input).toEqualTypeOf<{ title: string }>()
        return { ok: true as const }
      }),
  },
  health: t.procedure.query(() => 'ok' as const),
  onTick: t.procedure.input(number).subscription(async function* () {
    yield tracked('1', { n: 1 })
  }),
  onPlain: t.procedure.subscription(async function* () {
    yield 'x'
  }),
})
type AppRouter = typeof appRouter

describe('server types', () => {
  it('types the resolver input from the validator output', () => {
    t.procedure.input(object({ a: number })).input(object({ b: string })).query(({ input }) => {
      expectTypeOf(input).toEqualTypeOf<{ a: number; b: string }>()
    })
  })

  it('leaves the input undefined without a validator', () => {
    t.procedure.query(({ input }) => {
      expectTypeOf(input).toEqualTypeOf<undefined>()
    })
  })

  it('adds context from each middleware, in order', () => {
    t.procedure
      .use(isAuthed)
      .use(({ next }) => next({ ctx: { requestId: 'r' } }))
      .query(({ ctx }) => {
        expectTypeOf(ctx).toEqualTypeOf<{ user: { id: number }; requestId: string }>()
      })
    t.procedure.query(({ ctx }) => {
      expectTypeOf(ctx.user).toEqualTypeOf<{ id: number } | null>()
    })
  })

  it('types meta', () => {
    t.procedure.meta({ public: true })
    // @ts-expect-error: not part of the meta type
    t.procedure.meta({ nope: true })
  })

  it('makes the resolver return what .output() expects', () => {
    t.procedure.output(number).query(() => 1)
    // @ts-expect-error: the output validator wants a number
    t.procedure.output(number).query(() => 'one')
  })

  it('requires middlewares to return next()', () => {
    // @ts-expect-error: a middleware must return the result of next()
    t.procedure.use(async () => ({ ok: true }))
  })

  it('types the server-side caller', async () => {
    const caller = appRouter.createCaller({ user: null })
    expectTypeOf(await caller.post.byId({ id: '1' })).toEqualTypeOf<{ id: number; title: string; createdAt: Date }>()
    // @ts-expect-error: the caller takes the validator's input type
    void caller.post.byId({ id: 1 })
    expectTypeOf(await caller.health()).toEqualTypeOf<'ok'>()
  })

  it('infers router inputs and outputs', () => {
    type Inputs = inferRouterInputs<AppRouter>
    type Outputs = inferRouterOutputs<AppRouter>
    expectTypeOf<Inputs['post']['byId']>().toEqualTypeOf<{ id: string }>()
    expectTypeOf<Inputs['post']['create']>().toEqualTypeOf<{ title: string }>()
    // No transformer: the Date went through JSON.
    expectTypeOf<Outputs['post']['byId']>().toEqualTypeOf<{ id: number; title: string; createdAt: string }>()
  })

  it('infers the context from a createContext function', () => {
    const createContext = async () => ({ db: { find: (id: number) => id } })
    const t2 = initTRPC.context<typeof createContext>().create()
    t2.procedure.query(({ ctx }) => {
      expectTypeOf(ctx.db.find).toEqualTypeOf<(id: number) => number>()
    })
  })
})

describe('client types', () => {
  const client = createTRPCClient<AppRouter>({ links: [httpBatchLink({ url: 'http://x' })] })

  it('mirrors the router with query, mutate and subscribe', async () => {
    expectTypeOf(await client.post.byId.query({ id: '1' })).toEqualTypeOf<{ id: number; title: string; createdAt: string }>()
    expectTypeOf(await client.post.create.mutate({ title: 't' })).toEqualTypeOf<{ ok: true }>()
    expectTypeOf(await client.health.query()).toEqualTypeOf<'ok'>()
    // @ts-expect-error: queries have no mutate
    void client.post.byId.mutate({ id: '1' })
    // @ts-expect-error: not a procedure
    void client.post.nope.query()
  })

  it('checks inputs', () => {
    // @ts-expect-error: id is a string on the wire
    void client.post.byId.query({ id: 1 })
    // @ts-expect-error: title is required
    void client.post.create.mutate({})
  })

  it('types subscription events, unwrapping tracked()', () => {
    client.onTick.subscribe(1, {
      onData(event) {
        expectTypeOf(event).toEqualTypeOf<{ id: string; data: { n: number } }>()
      },
      onError(err) {
        expectTypeOf(err).toEqualTypeOf<TRPCClientError<AppRouter>>()
      },
    })
    client.onPlain.subscribe(undefined, {
      onData(value) {
        expectTypeOf(value).toEqualTypeOf<string>()
      },
    })
  })

  it('types error data from the errorFormatter', () => {
    const t2 = initTRPC.create({
      errorFormatter: ({ shape }) => ({ ...shape, data: { ...shape.data, issues: [] as string[] } }),
    })
    const router = t2.router({ q: t2.procedure.query(() => 1) })
    type Err = TRPCClientError<typeof router>
    expectTypeOf<NonNullable<Err['data']>['issues']>().toEqualTypeOf<string[]>()
    expectTypeOf<NonNullable<Err['data']>['code']>().toEqualTypeOf<
      import('../src/server/index.ts').TRPC_ERROR_CODE_KEY
    >()
  })

  it('keeps rich types with a transformer, and requires it on the links', async () => {
    const t2 = initTRPC.create({ transformer: taggedJSON })
    const router = t2.router({ when: t2.procedure.query(() => new Date()) })
    const rich = createTRPCClient<typeof router>({ links: [httpBatchLink({ url: 'http://x', transformer: taggedJSON })] })
    expectTypeOf(await rich.when.query()).toEqualTypeOf<Date>()

    // @ts-expect-error: the server has a transformer, so the link needs it
    createTRPCClient<typeof router>({ links: [httpBatchLink({ url: 'http://x' })] })
    // @ts-expect-error: and a server without one must not get one
    createTRPCClient<AppRouter>({ links: [httpSubscriptionLink({ url: 'http://x', transformer: taggedJSON })] })
  })
})
