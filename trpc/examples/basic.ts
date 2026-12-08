/**
 * A tiny blog API, served over real HTTP: run with `npm run example`.
 *
 * The server and the client live in one file to keep it short. In an app
 * they are two programs, and the client imports only `type AppRouter`.
 * A logging `fetch` prints every request the client makes, so you can see
 * the protocol: one GET for a batch of queries, a POST for a mutation, a
 * long GET answered with events for a subscription.
 */
import { on, EventEmitter } from 'node:events'
import type { AddressInfo } from 'node:net'
import {
  createTRPCClient,
  httpBatchLink,
  httpSubscriptionLink,
  isTRPCClientError,
  splitLink,
  type FetchEsque,
} from '../src/client/index.ts'
import { createHTTPServer, initTRPC, tracked, TRPCError, type CreateContextOptions } from '../src/server/index.ts'
import { taggedJSON } from '../src/tagged-json.ts'

// ── 1. The server: context, procedures, a router ───────────────────────────

interface Post {
  id: number
  title: string
  author: string
  createdAt: Date
}
const posts: Post[] = [{ id: 1, title: 'Hello tRPC', author: 'ana', createdAt: new Date('2026-12-01T10:00:00Z') }]
const events = new EventEmitter()

const createContext = ({ req }: CreateContextOptions) => ({ user: req.headers.get('authorization')?.replace('Bearer ', '') ?? null })

const t = initTRPC.context<typeof createContext>().create({ transformer: taggedJSON })

const authedProcedure = t.procedure.use(({ ctx, next }) => {
  if (!ctx.user) throw new TRPCError({ code: 'UNAUTHORIZED', message: 'Sign in to post' })
  return next({ ctx: { user: ctx.user } }) // from here on, ctx.user is a string, not string | null
})

const appRouter = t.router({
  post: {
    list: t.procedure.query(() => posts),
    byId: t.procedure
      .input((value: unknown) => {
        if (typeof value !== 'number') throw new Error('Expected a post id')
        return value
      })
      .query(({ input }) => {
        const post = posts.find((p) => p.id === input)
        if (!post) throw new TRPCError({ code: 'NOT_FOUND', message: `No post ${input}` })
        return post
      }),
    add: authedProcedure
      .input((value: unknown) => {
        const title = (value as { title?: unknown } | null)?.title
        if (typeof title !== 'string' || title.length < 3) throw new Error('A title needs 3 characters or more')
        return { title }
      })
      .mutation(({ ctx, input }) => {
        const post = { id: posts.length + 1, title: input.title, author: ctx.user, createdAt: new Date() }
        posts.push(post)
        events.emit('add', post)
        return post
      }),
  },
  onPostAdd: t.procedure
    .input((value: unknown) => value as { lastEventId?: string } | undefined)
    .subscription(async function* ({ input, signal }) {
      // Listen first, then replay what the client missed: no event falls in between.
      const live = on(events, 'add', { signal: signal! })
      for (const post of posts.filter((p) => p.id > Number(input?.lastEventId ?? Infinity))) {
        yield tracked(String(post.id), post)
      }
      for await (const [post] of live) yield tracked(String((post as Post).id), post as Post)
    }),
})
export type AppRouter = typeof appRouter

const server = createHTTPServer({ router: appRouter, createContext, basePath: '/trpc' })
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/trpc`

// ── 2. The client: links, and a fetch that shows the wire ──────────────────

const loggingFetch: FetchEsque = (requestUrl, init) => {
  const { pathname, searchParams } = new URL(requestUrl)
  const query = [...searchParams].map(([k, v]) => `${k}=${v}`).join('&')
  console.log(`  ${(init.method ?? 'GET').padEnd(4)} ${pathname}${query ? `?${query}` : ''}${init.body ? `  body: ${init.body}` : ''}`)
  return fetch(requestUrl, init)
}

function makeClient(token?: string) {
  return createTRPCClient<AppRouter>({
    links: [
      splitLink({
        condition: (op) => op.type === 'subscription',
        true: httpSubscriptionLink({ url, transformer: taggedJSON, fetch: loggingFetch }),
        false: httpBatchLink({
          url,
          transformer: taggedJSON,
          fetch: loggingFetch,
          headers: token ? { authorization: `Bearer ${token}` } : {},
        }),
      }),
    ],
  })
}
const guest = makeClient()
const ana = makeClient('ana')

// ── 3. Two queries in the same tick: one request ───────────────────────────
console.log('--- batching: two queries, one request ---')
const [list, first] = await Promise.all([guest.post.list.query(), guest.post.byId.query(1)])
console.log(`  ${list.length} post(s); post 1 was created at ${first.createdAt.toISOString()} (a real Date: ${first.createdAt instanceof Date})`)

// ── 4. Errors arrive typed ─────────────────────────────────────────────────
console.log('\n--- errors ---')
for (const attempt of [() => guest.post.add.mutate({ title: 'Anonymous' }), () => ana.post.add.mutate({ title: 'no' })]) {
  try {
    await attempt()
  } catch (err) {
    if (isTRPCClientError<AppRouter>(err)) console.log(`  ${err.data?.code} (HTTP ${err.data?.httpStatus}): ${err.message}`)
  }
}

// ── 5. A subscription, live ────────────────────────────────────────────────
console.log('\n--- a subscription receives each new post ---')
const received: string[] = []
const subscription = guest.onPostAdd.subscribe(undefined, {
  onStarted: () => console.log('  (subscribed)'),
  onData: ({ id, data }) => {
    received.push(id)
    console.log(`  event id=${id}: "${data.title}" by ${data.author}`)
  },
})
await new Promise((resolve) => setTimeout(resolve, 50))
await ana.post.add.mutate({ title: 'Second post' })
await ana.post.add.mutate({ title: 'Third post' })
await new Promise((resolve) => setTimeout(resolve, 50))
subscription.unsubscribe()

// ── 6. Resuming: a client that saw id 2 gets only what came after ──────────
console.log('\n--- resuming from lastEventId = 2 ---')
await ana.post.add.mutate({ title: 'Posted while nobody listened' })
await new Promise<void>((resolve) => {
  const resumed = guest.onPostAdd.subscribe(
    { lastEventId: '2' },
    {
      onData: ({ id, data }) => {
        console.log(`  replayed id=${id}: "${data.title}"`)
        if (id === '4') {
          resumed.unsubscribe()
          resolve()
        }
      },
    },
  )
})

// ── 7. The raw protocol, without the client ────────────────────────────────
console.log('\n--- the same query with plain fetch ---')
const raw = await fetch(`${url}/post.byId?input=${encodeURIComponent(JSON.stringify(99))}`)
console.log(`  HTTP ${raw.status}`, JSON.stringify(await raw.json()))

server.closeAllConnections()
server.close()
