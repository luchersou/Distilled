import { EventEmitter, on } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import { fetchRequestHandler, initTRPC, tracked, TRPCError, type CreateContextOptions } from '../src/server/index.ts'
import { readSSEvents } from '../src/server/sse.ts'
import { taggedJSON } from '../src/tagged-json.ts'
import { number, object, string, tick } from './helpers.ts'

const createContext = ({ req }: CreateContextOptions) => ({ token: req.headers.get('authorization') })
const t = initTRPC.context<typeof createContext>().create()

const appRouter = t.router({
  hello: t.procedure.input(object({ name: string })).query(({ input }) => `hello ${input.name}`),
  noInput: t.procedure.query(() => 'none'),
  add: t.procedure.input(object({ a: number, b: number })).mutation(({ input }) => input.a + input.b),
  secret: t.procedure
    .use(({ ctx, next }) => {
      if (!ctx.token) throw new TRPCError({ code: 'UNAUTHORIZED', message: 'Log in first' })
      return next()
    })
    .query(() => 'secret'),
  events: t.procedure.input(object({ count: number })).subscription(async function* ({ input }) {
    for (let i = 1; i <= input.count; i++) yield { n: i }
  }),
})

function handle(path: string, init?: RequestInit & { onError?: (opts: unknown) => void }) {
  return fetchRequestHandler({
    router: appRouter,
    endpoint: '/trpc',
    req: new Request(`http://localhost/trpc/${path}`, init),
    createContext,
    ...(init?.onError ? { onError: init.onError } : {}),
  })
}

const input = (value: unknown) => encodeURIComponent(JSON.stringify(value))
const json = (res: Response): Promise<any> => res.json()

describe('queries and mutations over HTTP', () => {
  it('answers a GET query with the result envelope', async () => {
    const res = await handle(`hello?input=${input({ name: 'ana' })}`)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('application/json')
    expect(await json(res)).toEqual({ result: { data: 'hello ana' } })
  })

  it('accepts a query without input', async () => {
    expect(await json(await handle('noInput'))).toEqual({ result: { data: 'none' } })
  })

  it('answers a POST mutation, reading the input from the body', async () => {
    const res = await handle('add', { method: 'POST', body: JSON.stringify({ a: 2, b: 3 }), headers: { 'content-type': 'application/json' } })
    expect(await json(res)).toEqual({ result: { data: 5 } })
  })

  it('refuses the wrong method with 405 and an Allow header', async () => {
    const res = await handle('add', { method: 'GET' })
    expect(res.status).toBe(405)
    expect(res.headers.get('allow')).toBe('POST')
    const body = await json(res)
    expect(body.error.data.code).toBe('METHOD_NOT_SUPPORTED')
    expect((await handle('hello', { method: 'POST', body: '{}' })).status).toBe(405)
  })

  it('answers an unknown path with 404', async () => {
    const res = await handle('nope')
    expect(res.status).toBe(404)
    expect(await json(res)).toEqual({
      error: { code: -32004, message: 'No procedure found on path "nope"', data: { code: 'NOT_FOUND', httpStatus: 404, path: 'nope' } },
    })
  })

  it('answers invalid input with 400', async () => {
    const res = await handle(`hello?input=${input({ name: 1 })}`)
    expect(res.status).toBe(400)
    expect((await json(res)).error.data.code).toBe('BAD_REQUEST')
  })

  it('answers malformed JSON with 400', async () => {
    const res = await handle('hello?input=%7Bnot-json')
    expect(res.status).toBe(400)
    expect((await json(res)).error.data.code).toBe('BAD_REQUEST')
  })

  it('creates the context from the request', async () => {
    expect((await handle('secret')).status).toBe(401)
    const res = await handle('secret', { headers: { authorization: 'Bearer x' } })
    expect(await json(res)).toEqual({ result: { data: 'secret' } })
  })

  it('calls onError with the failed call', async () => {
    const onError = vi.fn()
    await handle('secret', { onError })
    expect(onError).toHaveBeenCalledOnce()
    expect(onError.mock.calls[0]?.[0]).toMatchObject({ path: 'secret', type: 'query', ctx: { token: null } })
    expect(onError.mock.calls[0]?.[0].error.code).toBe('UNAUTHORIZED')
  })

  it('does not read the input of a call rejected before validation', async () => {
    // The body is not even JSON, but the auth middleware runs first.
    const router = t.router({
      guarded: t.procedure
        .use(() => {
          throw new TRPCError({ code: 'FORBIDDEN' })
        })
        .input(object({ a: number }))
        .mutation(() => 1),
    })
    const res = await fetchRequestHandler({
      router,
      endpoint: '/trpc',
      req: new Request('http://localhost/trpc/guarded', { method: 'POST', body: 'not json' }),
    })
    expect(res.status).toBe(403)
  })

  it('mounts under any endpoint', async () => {
    const res = await fetchRequestHandler({ router: appRouter, endpoint: '/api/trpc/', req: new Request('http://localhost/api/trpc/noInput') })
    expect(await json(res)).toEqual({ result: { data: 'none' } })
  })
})

describe('batching', () => {
  it('answers several calls in one request, in order', async () => {
    const res = await handle(`hello,noInput?batch=1&input=${input({ 0: { name: 'ana' } })}`)
    expect(res.status).toBe(200)
    expect(await json(res)).toEqual([{ result: { data: 'hello ana' } }, { result: { data: 'none' } }])
  })

  it('answers 207 when the calls of a batch end differently', async () => {
    const res = await handle(`noInput,secret?batch=1`)
    expect(res.status).toBe(207)
    const body = await json(res)
    expect(body[0]).toEqual({ result: { data: 'none' } })
    expect(body[1].error.data).toMatchObject({ code: 'UNAUTHORIZED', httpStatus: 401, path: 'secret' })
  })

  it('uses the common status when every call fails the same way', async () => {
    const res = await handle(`secret,secret?batch=1`)
    expect(res.status).toBe(401)
  })

  it('batches mutations through POST', async () => {
    const res = await handle('add,add?batch=1', { method: 'POST', body: JSON.stringify({ 0: { a: 1, b: 1 }, 1: { a: 2, b: 2 } }) })
    expect(await json(res)).toEqual([{ result: { data: 2 } }, { result: { data: 4 } }])
  })

  it('can be turned off', async () => {
    const res = await fetchRequestHandler({
      router: appRouter,
      endpoint: '/trpc',
      req: new Request('http://localhost/trpc/noInput,noInput?batch=1'),
      allowBatching: false,
    })
    expect(res.status).toBe(400)
  })
})

describe('error formatting and transformers', () => {
  it('lets an errorFormatter extend the shape', async () => {
    const t2 = initTRPC.create({
      errorFormatter: ({ shape, error }) => ({ ...shape, data: { ...shape.data, reason: error.cause?.message ?? null } }),
    })
    const router = t2.router({
      q: t2.procedure.query(() => {
        throw new TRPCError({ code: 'CONFLICT', cause: new Error('taken') })
      }),
    })
    const res = await fetchRequestHandler({ router, endpoint: '/trpc', req: new Request('http://localhost/trpc/q') })
    expect(res.status).toBe(409)
    expect((await json(res)).error.data).toEqual({ code: 'CONFLICT', httpStatus: 409, path: 'q', reason: 'taken' })
  })

  it('adds the stack in development only', async () => {
    const make = (isDev: boolean) => {
      const t2 = initTRPC.create({ isDev })
      return t2.router({
        q: t2.procedure.query(() => {
          throw new Error('x')
        }),
      })
    }
    const body = async (isDev: boolean) =>
      json(await fetchRequestHandler({ router: make(isDev), endpoint: '/trpc', req: new Request('http://localhost/trpc/q') }))
    expect((await body(true)).error.data.stack).toContain('Error: x')
    expect((await body(false)).error.data.stack).toBeUndefined()
  })

  it('applies the transformer to inputs and outputs, not to the envelope', async () => {
    const t2 = initTRPC.create({ transformer: taggedJSON })
    const router = t2.router({
      nextDay: t2.procedure.input((v: unknown) => v as Date).query(({ input }) => new Date(input.getTime() + 86_400_000)),
    })
    const sent = taggedJSON.serialize(new Date('2026-01-01T00:00:00.000Z'))
    const res = await fetchRequestHandler({ router, endpoint: '/trpc', req: new Request(`http://localhost/trpc/nextDay?input=${input(sent)}`) })
    const body = await json(res)
    expect(body).toEqual({ result: { data: { $t: 'Date', v: '2026-01-02T00:00:00.000Z' } } })
    expect(taggedJSON.deserialize(body.result.data)).toEqual(new Date('2026-01-02T00:00:00.000Z'))
  })
})

describe('subscriptions over SSE', () => {
  async function events(res: Response) {
    const out = []
    for await (const event of readSSEvents(res.body!)) out.push(event)
    return out
  }

  it('streams each yielded value as an event, between connected and return', async () => {
    const res = await handle(`events?input=${input({ count: 2 })}`)
    expect(res.headers.get('content-type')).toBe('text/event-stream')
    expect(await res.text()).toBe(
      'event: connected\ndata: {}\n\n' + 'data: {"n":1}\n\n' + 'data: {"n":2}\n\n' + 'event: return\ndata: \n\n',
    )
  })

  it('sends tracked events with an id, and passes lastEventId back to the procedure', async () => {
    const t2 = initTRPC.create()
    const seen: unknown[] = []
    const router = t2.router({
      feed: t2.procedure
        .input((v: unknown) => v as { lastEventId?: string } | undefined)
        .subscription(async function* ({ input }) {
          seen.push(input?.lastEventId)
          const start = Number(input?.lastEventId ?? 0)
          for (let i = start + 1; i <= start + 2; i++) yield tracked(String(i), `item ${i}`)
        }),
    })
    const call = (url: string, headers?: Record<string, string>) =>
      fetchRequestHandler({ router, endpoint: '/trpc', req: new Request(`http://localhost/trpc/${url}`, headers ? { headers } : {}) })

    expect((await events(await call('feed'))).filter((e) => e.event === 'message')).toEqual([
      { event: 'message', data: '"item 1"', id: '1' },
      { event: 'message', data: '"item 2"', id: '2' },
    ])
    const resumed = await events(await call('feed', { 'last-event-id': '2' }))
    expect(resumed.filter((e) => e.event === 'message').map((e) => e.id)).toEqual(['3', '4'])
    await events(await call(`feed?lastEventId=7`))
    expect(seen).toEqual([undefined, '2', '7'])
  })

  it('sends an error as a serialized-error event, with status 200', async () => {
    const onError = vi.fn()
    const t2 = initTRPC.create()
    const router = t2.router({
      failing: t2.procedure.subscription(async function* () {
        yield 1
        throw new TRPCError({ code: 'FORBIDDEN', message: 'no more' })
      }),
    })
    const res = await fetchRequestHandler({ router, endpoint: '/trpc', req: new Request('http://localhost/trpc/failing'), onError })
    expect(res.status).toBe(200)
    const all = await events(res)
    expect(all.map((e) => e.event)).toEqual(['connected', 'message', 'serialized-error'])
    expect(JSON.parse(all[2]!.data)).toMatchObject({ code: -32003, message: 'no more', data: { code: 'FORBIDDEN' } })
    expect(onError).toHaveBeenCalledOnce()
  })

  it('reports a middleware failure through the stream too', async () => {
    const all = await events(await handle(`events?input=${input({ count: 'x' })}`))
    expect(all.map((e) => e.event)).toEqual(['connected', 'serialized-error'])
    expect(JSON.parse(all[1]!.data).data.code).toBe('BAD_REQUEST')
  })

  it('refuses subscriptions in a batch (a batch always answers JSON)', async () => {
    const res = await handle(`events?batch=1`)
    expect(res.status).toBe(400)
    expect((await json(res))[0].error.message).toBe('Cannot batch subscription calls')
  })

  it('aborts the procedure signal when the client cancels the stream', async () => {
    const t2 = initTRPC.create()
    let aborted = false
    const router = t2.router({
      forever: t2.procedure.subscription(async function* ({ signal }) {
        signal?.addEventListener('abort', () => (aborted = true))
        yield 'first'
        await new Promise(() => {}) // never resolves: only the signal can end this
      }),
    })
    const res = await fetchRequestHandler({ router, endpoint: '/trpc', req: new Request('http://localhost/trpc/forever') })
    const reader = res.body!.getReader()
    await reader.read() // connected
    await reader.read() // first
    await reader.cancel()
    await tick()
    expect(aborted).toBe(true)
  })

  it('treats an AbortError after the client left as the end, not a failure', async () => {
    const t2 = initTRPC.create()
    const emitter = new EventEmitter()
    const onError = vi.fn()
    const router = t2.router({
      live: t2.procedure.subscription(async function* ({ signal }) {
        yield 'ready'
        for await (const [value] of on(emitter, 'value', { signal: signal! })) yield value
      }),
    })
    const res = await fetchRequestHandler({ router, endpoint: '/trpc', req: new Request('http://localhost/trpc/live'), onError })
    const reader = res.body!.getReader()
    await reader.read() // connected
    await reader.read() // ready
    await tick() // let the generator reach the `on()` wait
    expect(emitter.listenerCount('value')).toBe(1)
    await reader.cancel()
    await tick()
    expect(emitter.listenerCount('value')).toBe(0)
    expect(onError).not.toHaveBeenCalled()
  })

  it('sends pings while the generator is quiet, when enabled', async () => {
    const t2 = initTRPC.create({ sse: { ping: { enabled: true, intervalMs: 10 } } })
    const router = t2.router({
      slow: t2.procedure.subscription(async function* () {
        await tick(35)
        yield 'done'
      }),
    })
    const res = await fetchRequestHandler({ router, endpoint: '/trpc', req: new Request('http://localhost/trpc/slow') })
    const names = (await events(res)).map((e) => e.event)
    expect(names.filter((n) => n === 'ping').length).toBeGreaterThanOrEqual(2)
    expect(names.slice(-2)).toEqual(['message', 'return'])
  })
})
