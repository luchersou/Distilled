import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createTRPCClient,
  httpBatchLink,
  httpLink,
  httpSubscriptionLink,
  isTRPCClientError,
  loggerLink,
  observable,
  splitLink,
  TRPCClientError,
  type LoggerLinkEntry,
  type TRPCLink,
} from '../src/client/index.ts'
import { createHTTPServer, initTRPC, tracked, TRPCError } from '../src/server/index.ts'
import { taggedJSON } from '../src/tagged-json.ts'
import { createLocalFetch, number, object, string, tick, URL_BASE } from './helpers.ts'

const t = initTRPC.context<{ user: string | null }>().create()

const posts = [{ id: 1, title: 'first' }]
const appRouter = t.router({
  post: {
    byId: t.procedure.input(object({ id: number })).query(({ input }) => {
      const post = posts.find((p) => p.id === input.id)
      if (!post) throw new TRPCError({ code: 'NOT_FOUND', message: `No post ${input.id}` })
      return post
    }),
    create: t.procedure.input(object({ title: string })).mutation(({ input, ctx }) => ({ id: 2, title: input.title, by: ctx.user })),
  },
  slow: t.procedure.query(async ({ signal }) => {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, 1000)
      signal?.addEventListener('abort', () => {
        clearTimeout(timer)
        reject(new Error('aborted'))
      })
    })
    return 'late'
  }),
  now: t.procedure.query(() => new Date('2026-12-08T00:00:00.000Z')),
})
type AppRouter = typeof appRouter

function setup(linkFactory: (fetch: (url: string, init: RequestInit) => Promise<Response>) => TRPCLink<AppRouter>[]) {
  const local = createLocalFetch({ router: appRouter, createContext: ({ req }) => ({ user: req.headers.get('x-user') }) })
  const client = createTRPCClient<AppRouter>({ links: linkFactory(local.fetch) })
  return { client, requests: local.requests }
}

describe('the typed client', () => {
  it('calls queries and mutations by path', async () => {
    const { client, requests } = setup((fetch) => [httpLink({ url: URL_BASE, fetch, headers: { 'x-user': 'ana' } })])
    expect(await client.post.byId.query({ id: 1 })).toEqual({ id: 1, title: 'first' })
    expect(await client.post.create.mutate({ title: 'new' })).toEqual({ id: 2, title: 'new', by: 'ana' })
    expect(requests.map((r) => `${r.method} ${new URL(r.url).pathname}`)).toEqual(['GET /trpc/post.byId', 'POST /trpc/post.create'])
  })

  it('rejects with a TRPCClientError carrying the server shape', async () => {
    const { client } = setup((fetch) => [httpLink({ url: URL_BASE, fetch })])
    const error = await client.post.byId.query({ id: 99 }).catch((err: unknown) => err)
    expect(isTRPCClientError<AppRouter>(error)).toBe(true)
    const clientError = error as TRPCClientError<AppRouter>
    expect(clientError.message).toBe('No post 99')
    expect(clientError.data).toMatchObject({ code: 'NOT_FOUND', httpStatus: 404, path: 'post.byId' })
    expect(clientError.shape?.code).toBe(-32004)
  })

  it('wraps network errors in a TRPCClientError', async () => {
    const client = createTRPCClient<AppRouter>({
      links: [httpLink({ url: URL_BASE, fetch: () => Promise.reject(new TypeError('fetch failed')) })],
    })
    const error = (await client.post.byId.query({ id: 1 }).catch((err: unknown) => err)) as TRPCClientError<AppRouter>
    expect(error).toBeInstanceOf(TRPCClientError)
    expect(error.message).toBe('fetch failed')
    expect(error.data).toBeUndefined()
  })

  it('aborts a request through its signal', async () => {
    const { client } = setup((fetch) => [httpLink({ url: URL_BASE, fetch })])
    const abort = new AbortController()
    const promise = client.slow.query(undefined, { signal: abort.signal })
    setTimeout(() => abort.abort(), 10)
    await expect(promise).rejects.toBeInstanceOf(TRPCClientError)
  })

  it('throws on a method that is not query, mutate or subscribe', () => {
    const { client } = setup((fetch) => [httpLink({ url: URL_BASE, fetch })])
    expect(() => (client.post.byId as any).fetch({ id: 1 })).toThrow(/not a client method/)
  })

  it('needs a terminating link', async () => {
    const client = createTRPCClient<AppRouter>({ links: [loggerLink({ logger: () => {} })] })
    await expect(client.post.byId.query({ id: 1 })).rejects.toThrow(/forget to add an ending link/)
  })
})

describe('httpBatchLink', () => {
  it('sends calls made in the same tick as one request, each settling on its own', async () => {
    const { client, requests } = setup((fetch) => [httpBatchLink({ url: URL_BASE, fetch })])
    const results = await Promise.allSettled([
      client.post.byId.query({ id: 1 }),
      client.post.byId.query({ id: 99 }),
      client.now.query(),
    ])
    expect(requests).toHaveLength(1)
    const url = new URL(requests[0]!.url)
    expect(url.pathname).toBe('/trpc/post.byId,post.byId,now')
    expect(url.searchParams.get('batch')).toBe('1')
    expect(JSON.parse(url.searchParams.get('input')!)).toEqual({ 0: { id: 1 }, 1: { id: 99 } })
    expect(results[0]).toEqual({ status: 'fulfilled', value: { id: 1, title: 'first' } })
    expect(results[1]).toMatchObject({ status: 'rejected', reason: { message: 'No post 99' } })
    expect(results[2]).toEqual({ status: 'fulfilled', value: '2026-12-08T00:00:00.000Z' })
  })

  it('keeps queries and mutations in separate batches', async () => {
    const { client, requests } = setup((fetch) => [httpBatchLink({ url: URL_BASE, fetch })])
    await Promise.all([client.post.byId.query({ id: 1 }), client.post.create.mutate({ title: 'a' }), client.post.create.mutate({ title: 'b' })])
    expect(requests.map((r) => `${r.method} ${new URL(r.url).pathname}`).sort()).toEqual([
      'GET /trpc/post.byId',
      'POST /trpc/post.create,post.create',
    ])
  })

  it('does not batch calls made in different ticks', async () => {
    const { client, requests } = setup((fetch) => [httpBatchLink({ url: URL_BASE, fetch })])
    await client.post.byId.query({ id: 1 })
    await client.post.byId.query({ id: 1 })
    expect(requests).toHaveLength(2)
  })

  it('splits a batch at maxItems and at maxURLLength', async () => {
    const byItems = setup((fetch) => [httpBatchLink({ url: URL_BASE, fetch, maxItems: 2 })])
    await Promise.all([1, 1, 1, 1, 1].map((id) => byItems.client.post.byId.query({ id })))
    expect(byItems.requests.map((r) => new URL(r.url).pathname.split(',').length)).toEqual([2, 2, 1])

    const byLength = setup((fetch) => [httpBatchLink({ url: URL_BASE, fetch, maxURLLength: 120 })])
    await Promise.all([1, 1, 1].map((id) => byLength.client.post.byId.query({ id })))
    expect(byLength.requests.length).toBeGreaterThan(1)
    for (const request of byLength.requests) expect(request.url.length).toBeLessThanOrEqual(120)
  })

  it('drops a call aborted before the batch leaves', async () => {
    const { client, requests } = setup((fetch) => [httpBatchLink({ url: URL_BASE, fetch })])
    const abort = new AbortController()
    const kept = client.post.byId.query({ id: 1 })
    const dropped = client.post.byId.query({ id: 1 }, { signal: abort.signal })
    abort.abort()
    await expect(dropped).rejects.toBeInstanceOf(TRPCClientError)
    await kept
    expect(new URL(requests[0]!.url).pathname).toBe('/trpc/post.byId')
  })
})

describe('transformers end to end', () => {
  const t2 = initTRPC.create({ transformer: taggedJSON })
  const router = t2.router({
    shift: t2.procedure
      .input((v: unknown) => v as { at: Date; tags: Set<string> })
      .query(({ input }) => ({ at: new Date(input.at.getTime() + 1000), tags: new Map([...input.tags].map((tag) => [tag, tag.length])) })),
  })

  it('round-trips dates, sets and maps', async () => {
    const local = createLocalFetch({ router })
    const client = createTRPCClient<typeof router>({ links: [httpBatchLink({ url: URL_BASE, fetch: local.fetch, transformer: taggedJSON })] })
    const result = await client.shift.query({ at: new Date(0), tags: new Set(['ab', 'c']) })
    expect(result.at).toEqual(new Date(1000))
    expect(result.tags).toEqual(new Map([['ab', 2], ['c', 1]]))
  })
})

describe('links', () => {
  it('logs operations going up and results coming down', async () => {
    const entries: LoggerLinkEntry<AppRouter>[] = []
    const { client } = setup((fetch) => [loggerLink({ logger: (entry) => entries.push(entry) }), httpLink({ url: URL_BASE, fetch })])
    await client.post.byId.query({ id: 1 })
    await client.post.byId.query({ id: 99 }).catch(() => {})
    expect(entries.map((e) => `${e.direction} ${e.op.id} ${e.op.path}`)).toEqual([
      'up 1 post.byId',
      'down 1 post.byId',
      'up 2 post.byId',
      'down 2 post.byId',
    ])
    expect(entries[3]).toMatchObject({ result: expect.any(TRPCClientError) })
  })

  it('routes operations with splitLink', async () => {
    const a = setup((fetch) => [
      splitLink({
        condition: (op) => op.context['skipBatch'] === true,
        true: httpLink({ url: URL_BASE, fetch }),
        false: httpBatchLink({ url: URL_BASE, fetch }),
      }),
    ])
    await Promise.all([
      a.client.post.byId.query({ id: 1 }),
      a.client.post.byId.query({ id: 1 }),
      a.client.post.byId.query({ id: 1 }, { context: { skipBatch: true } }),
    ])
    expect(a.requests.map((r) => new URL(r.url).searchParams.get('batch')).sort()).toEqual(['1', null])
  })

  it('lets a custom link change the operation or answer it', async () => {
    const calls: string[] = []
    const prefixLink: TRPCLink<AppRouter> = () => ({ op, next }) => {
      calls.push(op.path)
      return next({ ...op, input: { id: 1 } })
    }
    const cacheLink: TRPCLink<AppRouter> = () => ({ op, next }) =>
      op.path === 'now' ? observable((observer) => observer.next({ result: { data: 'cached' } })) : next(op)
    const { client, requests } = setup((fetch) => [prefixLink, cacheLink, httpLink({ url: URL_BASE, fetch })])
    expect(await client.post.byId.query({ id: 42 })).toEqual({ id: 1, title: 'first' })
    expect(await client.now.query()).toBe('cached')
    expect(calls).toEqual(['post.byId', 'now'])
    expect(requests).toHaveLength(1)
  })
})

describe('subscriptions', () => {
  function subscriptionRouter() {
    const t3 = initTRPC.create({ transformer: taggedJSON })
    const state = { connections: 0, lastEventIds: [] as (string | undefined)[], ended: 0 }
    const router = t3.router({
      ticks: t3.procedure.input((v: unknown) => v as { upTo: number; lastEventId?: string }).subscription(async function* ({ input, signal }) {
        state.connections++
        state.lastEventIds.push(input.lastEventId)
        try {
          for (let i = Number(input.lastEventId ?? 0) + 1; i <= input.upTo; i++) {
            if (signal?.aborted) return
            yield tracked(String(i), { i, at: new Date(i) })
            await tick(5)
          }
        } finally {
          state.ended++
        }
      }),
      plain: t3.procedure.subscription(async function* () {
        yield 'a'
        yield 'b'
      }),
      denied: t3.procedure
        .use(() => {
          throw new TRPCError({ code: 'UNAUTHORIZED' })
        })
        .subscription(async function* () {
          yield 1
        }),
      flaky: t3.procedure.subscription(async function* () {
        throw new Error('boom') // INTERNAL_SERVER_ERROR: worth retrying
      }),
    })
    return { router, state }
  }

  function subscribeClient(router: ReturnType<typeof subscriptionRouter>['router'], fetch: (url: string, init: RequestInit) => Promise<Response>) {
    return createTRPCClient<typeof router>({
      links: [
        splitLink({
          condition: (op) => op.type === 'subscription',
          true: httpSubscriptionLink({ url: URL_BASE, fetch, transformer: taggedJSON, reconnectDelayMs: 5 }),
          false: httpBatchLink({ url: URL_BASE, fetch, transformer: taggedJSON }),
        }),
      ],
    })
  }

  it('delivers events in order, with tracked ids, then completes', async () => {
    const { router } = subscriptionRouter()
    const client = subscribeClient(router, createLocalFetch({ router }).fetch)
    const log: unknown[] = []
    await new Promise<void>((resolve) => {
      client.ticks.subscribe(
        { upTo: 3 },
        {
          onStarted: () => log.push('started'),
          onData: (event) => log.push(event),
          onStopped: () => log.push('stopped'),
          onComplete: () => {
            log.push('complete')
            resolve()
          },
        },
      )
    })
    expect(log).toEqual([
      'started',
      { id: '1', data: { i: 1, at: new Date(1) } },
      { id: '2', data: { i: 2, at: new Date(2) } },
      { id: '3', data: { i: 3, at: new Date(3) } },
      'stopped',
      'complete',
    ])
  })

  it('delivers untracked events as plain values', async () => {
    const { router } = subscriptionRouter()
    const client = subscribeClient(router, createLocalFetch({ router }).fetch)
    const values: string[] = []
    await new Promise<void>((resolve) => client.plain.subscribe(undefined, { onData: (v) => values.push(v), onComplete: resolve }))
    expect(values).toEqual(['a', 'b'])
  })

  it('reports connection states', async () => {
    const { router } = subscriptionRouter()
    const client = subscribeClient(router, createLocalFetch({ router }).fetch)
    const states: string[] = []
    await new Promise<void>((resolve) =>
      client.plain.subscribe(undefined, { onConnectionStateChange: (s) => states.push(s.state), onComplete: resolve }),
    )
    expect(states).toEqual(['connecting', 'pending', 'idle'])
  })

  it('stops the server generator when the client unsubscribes', async () => {
    const { router, state } = subscriptionRouter()
    const client = subscribeClient(router, createLocalFetch({ router }).fetch)
    const received: number[] = []
    const sub = client.ticks.subscribe({ upTo: 1000 }, { onData: (event) => received.push(event.data.i) })
    await vi.waitFor(() => expect(received.length).toBeGreaterThanOrEqual(2))
    sub.unsubscribe()
    await vi.waitFor(() => expect(state.ended).toBe(1))
    const count = received.length
    await tick(30)
    expect(received.length).toBe(count)
  })

  it('fails on a non-retryable error', async () => {
    const { router } = subscriptionRouter()
    const client = subscribeClient(router, createLocalFetch({ router }).fetch)
    const error = await new Promise<TRPCClientError<typeof router>>((resolve) => client.denied.subscribe(undefined, { onError: resolve }))
    expect(error).toBeInstanceOf(TRPCClientError)
    expect(error.data?.code).toBe('UNAUTHORIZED')
  })

  it('reconnects on a retryable error', async () => {
    const { router } = subscriptionRouter()
    const local = createLocalFetch({ router })
    const client = subscribeClient(router, local.fetch)
    const states: { state: string; error: string | undefined }[] = []
    const sub = client.flaky.subscribe(undefined, {
      onConnectionStateChange: (s) => states.push({ state: s.state, error: s.error?.message }),
    })
    await vi.waitFor(() => expect(local.requests.length).toBeGreaterThanOrEqual(3))
    sub.unsubscribe()
    expect(states).toContainEqual({ state: 'connecting', error: 'boom' })
  })

  it('resumes from the last event id after the connection drops', async () => {
    const { router, state } = subscriptionRouter()
    const local = createLocalFetch({ router })
    // A fetch whose first response body breaks after two events.
    let first = true
    const flakyFetch = async (url: string, init: RequestInit) => {
      const res = await local.fetch(url, init)
      if (!first) return res
      first = false
      const reader = res.body!.getReader()
      let events = 0
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          const { value, done } = await reader.read()
          if (done) return controller.close()
          controller.enqueue(value)
          events += new TextDecoder().decode(value).includes('id: ') ? 1 : 0
          if (events === 2) {
            void reader.cancel()
            controller.error(new TypeError('network lost'))
          }
        },
      })
      return new Response(body, { headers: res.headers })
    }
    const client = subscribeClient(router, flakyFetch)
    const ids: string[] = []
    const errors: (string | undefined)[] = []
    await new Promise<void>((resolve) =>
      client.ticks.subscribe(
        { upTo: 4 },
        {
          onData: (event) => ids.push(event.id),
          onConnectionStateChange: (s) => s.error && errors.push(s.error.message),
          onComplete: resolve,
        },
      ),
    )
    expect(ids).toEqual(['1', '2', '3', '4'])
    expect(errors).toEqual(['network lost'])
    expect(state.lastEventIds).toEqual([undefined, '2'])
    expect(new URL(local.requests[1]!.url).searchParams.get('input')).toContain('"lastEventId":"2"')
  })
})

describe('over a real HTTP server', () => {
  let close: (() => Promise<void>) | undefined
  afterEach(async () => {
    await close?.()
    close = undefined
  })

  it('serves queries, batches and subscriptions through node:http', async () => {
    const t4 = initTRPC.create()
    const router = t4.router({
      hello: t4.procedure.input(object({ name: string })).query(({ input }) => `hello ${input.name}`),
      countdown: t4.procedure.input(number).subscription(async function* ({ input }) {
        for (let i = input; i > 0; i--) yield i
      }),
    })
    const server = createHTTPServer({ router, basePath: '/trpc' })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    close = () => new Promise((resolve) => server.close(() => resolve()))
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/trpc`

    const client = createTRPCClient<typeof router>({
      links: [splitLink({ condition: (op) => op.type === 'subscription', true: httpSubscriptionLink({ url }), false: httpBatchLink({ url }) })],
    })
    expect(await Promise.all([client.hello.query({ name: 'a' }), client.hello.query({ name: 'b' })])).toEqual(['hello a', 'hello b'])
    const values: number[] = []
    await new Promise<void>((resolve) => client.countdown.subscribe(3, { onData: (v) => values.push(v), onComplete: resolve }))
    expect(values).toEqual([3, 2, 1])
  })
})
