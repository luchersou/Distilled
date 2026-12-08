# tRPC — conceptual model

A small, readable reimplementation of the core ideas behind
[**tRPC**](https://github.com/trpc/trpc), the library for end-to-end
typesafe APIs, in TypeScript. It is meant to be studied, not used in
production: about 1,850 lines of code (about 2,600 with comments) that
show how the real library works. It covers both packages, the server and
the client, and speaks the same protocol on the wire. A batch, an error or
an SSE stream looks the same as the original's.

Original project: **https://github.com/trpc/trpc** (packages `@trpc/server` and `@trpc/client`, v11.36)

## Architecture in one picture

```
SERVER                                                     CLIENT
initTRPC.context<Ctx>().create({ transformer, errorFormatter })
   │
   ├─ t.procedure ─.use(mw)─.input(schema)─.query(fn)      createTRPCClient<typeof appRouter>({ links })
   │     immutable builder; the types travel in              │  recursive Proxy: client.post.byId.query(1)
   │     7 type parameters; runtime = list of middlewares     │  becomes  query('post.byId', 1)
   │                                                          ▼
   ├─ t.router({ post: { byId, create } })                 operation { id, type, path, input, context, signal }
   │     nested record (for types and callers)                │
   │     + flat map 'post.byId' → procedure (for HTTP)        ▼  link chain (observables)
   │                                                       loggerLink ─► splitLink ─┬─► httpBatchLink ──┐
   │  createCaller(ctx): same proxy, in-process                                     └─► httpSubscriptionLink
   ▼                                                                                                     │
fetchRequestHandler(Request) ──► Response  ◄──────────────── GET  /trpc/post.byId,post.list?batch=1&input=…
   parse paths + lazy inputs → createContext                  POST /trpc/post.create   body: {…}
   → each call: middlewares → validators → resolver           GET  /trpc/onPost   → text/event-stream
   ← { result: { data } } | { error: { code, message, data } }   (one envelope per call; 207 if a batch disagrees)
   ← subscription: SSE  connected · data/id · ping · return · serialized-error
```

The only thing the client knows about the server is a **type**:
`typeof appRouter`, imported with `import type` and erased at runtime.
Every procedure keeps its input and output types in a phantom
`_def.$types` property (`null` at runtime), and the client's mapped types
read them from there. Nothing is generated, so renaming a field on the
server breaks the client's build on the next keystroke.

| Concept | Where |
| --- | --- |
| Type helpers: `Overwrite`, `Simplify`, the unset marker, `Serialize` (what JSON does to a type) | [src/server/types.ts](src/server/types.ts) |
| The wire format: JSON-RPC codes, envelopes, HTTP statuses (207 for mixed batches) | [src/server/rpc.ts](src/server/rpc.ts) |
| `TRPCError`, wrapping unknown errors, the default error shape and `errorFormatter` | [src/server/error.ts](src/server/error.ts) |
| Transformers: what is serialized (payloads) and what is not (envelopes) | [src/server/transformer.ts](src/server/transformer.ts) |
| Validators: Standard Schema, `parse` objects, functions; input and output types | [src/server/parser.ts](src/server/parser.ts) |
| Procedures, phantom `$types` | [src/server/procedure.ts](src/server/procedure.ts) |
| **Middlewares**: the onion, `next({ ctx })` extending the context type, input and output validation | [src/server/middleware.ts](src/server/middleware.ts) |
| **The procedure builder**: immutable chain, seven type parameters, the resolver as the last middleware | [src/server/procedure-builder.ts](src/server/procedure-builder.ts) |
| Routers: nested record and flat map, `mergeRouters`, `createCaller` | [src/server/router.ts](src/server/router.ts) |
| `initTRPC`: context, meta, transformer and error shape, fixed once | [src/server/init.ts](src/server/init.ts) |
| The recursive proxy behind the caller and the client | [src/server/proxy.ts](src/server/proxy.ts) |
| `inferRouterInputs`, `inferRouterOutputs`, outputs as the client sees them | [src/server/inference.ts](src/server/inference.ts) |
| **The HTTP handler**: methods, batching, lazy inputs, context, status codes | [src/server/http.ts](src/server/http.ts) |
| **Subscriptions over SSE**: `tracked()`, the event stream, pings, and the client's parser | [src/server/sse.ts](src/server/sse.ts) |
| A `node:http` adapter (`createHTTPServer`) | [src/server/adapters/standalone.ts](src/server/adapters/standalone.ts) |
| Observables: what links pass to each other | [src/server/observable.ts](src/server/observable.ts) |
| **Links**: operations, results, the chain | [src/client/links/types.ts](src/client/links/types.ts) |
| `httpLink`, and building URLs and bodies | [src/client/links/http-link.ts](src/client/links/http-link.ts), [src/client/links/http-utils.ts](src/client/links/http-utils.ts) |
| **Batching**: the data loader and `httpBatchLink` | [src/client/links/data-loader.ts](src/client/links/data-loader.ts), [src/client/links/http-batch-link.ts](src/client/links/http-batch-link.ts) |
| `httpSubscriptionLink`: connection states, retry, resuming from the last event id | [src/client/links/http-subscription-link.ts](src/client/links/http-subscription-link.ts) |
| `splitLink`, `loggerLink` | [src/client/links/split-link.ts](src/client/links/split-link.ts), [src/client/links/logger-link.ts](src/client/links/logger-link.ts) |
| `TRPCClientError`, typed from the router's error shape | [src/client/error.ts](src/client/error.ts) |
| The untyped client, and the typed proxy over it | [src/client/untyped-client.ts](src/client/untyped-client.ts), [src/client/create-client.ts](src/client/create-client.ts) |
| A small transformer standing in for superjson (not part of tRPC) | [src/tagged-json.ts](src/tagged-json.ts) |

## Getting started

Requires **Node.js 22.18+**, so that `.ts` files run directly. There are no
runtime dependencies.

```bash
npm install
npm test            # procedures, HTTP protocol, client end to end, type inference
npm run typecheck   # tsc --noEmit
npm run example     # a blog API over node:http, printing every request the client makes
```

The example starts a real server and logs each request on the wire.
Two queries in the same tick leave as one `GET ...?batch=1`. A mutation
without a token comes back as a typed `UNAUTHORIZED`. A subscription gets
posts as they are added. A client that saw event `2` reconnects and gets
only what came after.

## API

### Server

```ts
import { initTRPC, TRPCError, tracked, createHTTPServer, type CreateContextOptions } from './src/server/index.ts'

const createContext = ({ req }: CreateContextOptions) => ({ user: getUser(req.headers.get('authorization')) })
const t = initTRPC.context<typeof createContext>().create()

const authed = t.procedure.use(({ ctx, next }) => {
  if (!ctx.user) throw new TRPCError({ code: 'UNAUTHORIZED' })
  return next({ ctx: { user: ctx.user } }) // the resolver sees ctx.user as non-nullable
})

export const appRouter = t.router({
  post: {
    byId: t.procedure.input(z.object({ id: z.string() })).query(({ input }) => db.post.find(input.id)),
    create: authed.input(z.object({ title: z.string() })).mutation(({ ctx, input }) => db.post.create(ctx.user, input)),
  },
  onPost: t.procedure.subscription(async function* ({ signal }) {
    for await (const [post] of on(events, 'post', { signal })) yield tracked(post.id, post)
  }),
})
export type AppRouter = typeof appRouter

createHTTPServer({ router: appRouter, createContext, basePath: '/trpc' }).listen(3000)
```

| Member | Description |
| --- | --- |
| `initTRPC.context<T>().meta<M>().create(opts)` | `T` may be the context type or the `createContext` function. Options: `transformer`, `errorFormatter`, `isDev` (adds stacks), `sse.ping`. |
| `t.procedure` | `.input(schema)` (chainable; objects merge), `.output(schema)`, `.meta(m)`, `.use(middleware)`, then `.query(fn)`, `.mutation(fn)` or `.subscription(fn)`. Every call returns a new builder. |
| `t.middleware(fn)` | A reusable middleware. `fn` gets `{ ctx, input, getRawInput, path, type, meta, signal, next }` and must return `next()`, optionally `next({ ctx })` or `next({ input })`. `.unstable_pipe(fn)` chains another. |
| `t.router(record)`, `t.mergeRouters(...routers)` | Records nest; routers nest. `then`, `call` and `apply` are reserved. Duplicate paths are refused. |
| `router.createCaller(ctx \| () => ctx, { onError })` | Calls procedures in-process, with the same middlewares. `t.createCallerFactory(router)` gives the same. |
| `fetchRequestHandler({ router, req, endpoint, createContext, onError, allowBatching })` | `Request` in, `Response` out. `createContext` gets `{ req, resHeaders, info }`. |
| `createHTTPServer(opts)`, `createHTTPHandler(opts)` | The same over `node:http`. |
| `tracked(id, value)` | Gives a subscription event an id. A reconnecting client sends the last one back, and the procedure gets it as `input.lastEventId`. |
| `inferRouterInputs<R>`, `inferRouterOutputs<R>` | The input and output types of every procedure, as the client sees them. |

Validators can be any [Standard Schema](https://standardschema.dev) (Zod 4,
Valibot, ArkType), an object with `parse`, or a function that returns the
value or throws. A failed input is a `BAD_REQUEST`, with the validator's
error as `cause`. A failed output is an `INTERNAL_SERVER_ERROR`. Any other
thrown value becomes an `INTERNAL_SERVER_ERROR` that keeps the original as
`cause`.

### Client

```ts
import { createTRPCClient, httpBatchLink, httpSubscriptionLink, splitLink } from './src/client/index.ts'
import type { AppRouter } from './server.ts'

const client = createTRPCClient<AppRouter>({
  links: [
    splitLink({
      condition: (op) => op.type === 'subscription',
      true: httpSubscriptionLink({ url: '/trpc' }),
      false: httpBatchLink({ url: '/trpc', headers: () => ({ authorization: token }) }),
    }),
  ],
})

const post = await client.post.byId.query({ id: '1' })
await client.post.create.mutate({ title: 'Hello' })
const sub = client.onPost.subscribe(undefined, { onData: ({ id, data }) => console.log(id, data.title) })
sub.unsubscribe()
```

| Member | Description |
| --- | --- |
| `.query(input, { signal, context })`, `.mutate(...)` | Resolve with the output or reject with a `TRPCClientError`. |
| `.subscribe(input, { onStarted, onData, onError, onStopped, onComplete, onConnectionStateChange, signal })` | Returns `{ unsubscribe }`. Tracked events arrive as `{ id, data }`. |
| `httpLink({ url, fetch?, headers?, transformer? })` | One request per call. |
| `httpBatchLink({ ..., maxItems?, maxURLLength? })` | Calls of the same type in the same tick share one request. |
| `httpSubscriptionLink({ url, fetch?, transformer?, reconnectDelayMs? })` | SSE. It reconnects on network errors and retryable (5xx) errors, sending the last event id. |
| `splitLink({ condition, true, false })`, `loggerLink({ logger?, enabled? })` | Routing and logging. A custom link is `() => ({ op, next }) => observable`. |
| `TRPCClientError` | `message`, `shape` and `data` (typed from the router's `errorFormatter`), `cause` for network errors. |

The `transformer` option is **required** on the links when the server has
one, and refused when it has none: the client's types read it from the
router. Without a transformer, outputs are typed as JSON would leave them.
A `Date` from the server is a `string` on the client.

### Behaviors that match tRPC

- **Protocol:** queries are `GET` with `?input=<json>`, mutations are
  `POST` with a JSON body, and subscriptions are `GET` with an SSE
  response. The wrong method gets a `405` with an `Allow` header. Responses
  are `{ result: { data } }` or `{ error: { code, message, data } }`.
- **Batching:** `GET /a,b?batch=1&input={"0":…,"1":…}` returns an array in
  the same order. Each call settles alone. The status is the calls' common
  one, or `207`. Subscriptions cannot be batched.
- **Laziness:** the input is parsed only when a validator asks for it, so
  a call rejected by an auth middleware never parses its body. The context
  is created once per request and shared by every call in a batch.
- **Errors:** `onError` runs for every failed call. `errorFormatter`
  shapes what is sent. Stacks are included only in development.
- **Middlewares** run in the order they were added, as an onion. An error
  becomes a `{ ok: false }` result on the way out, so an outer middleware
  can observe it. A middleware that forgets `return next()` is a type
  error and, at runtime, an `INTERNAL_SERVER_ERROR`.
- **Subscriptions:** a failure before the stream starts (a middleware, a
  bad input) still answers `200` and sends a `serialized-error` event,
  because an `EventSource` cannot read error bodies. When the client
  disconnects, the procedure's `signal` aborts and the generator is
  returned.

## What this model leaves out

This model covers only the core of tRPC. It does not include:

- WebSockets (`wsLink`, `applyWSSHandler`, `createWSClient`) and the
  JSON-RPC-over-WS message format. SSE covers subscriptions here.
- streaming responses (`httpBatchStreamLink`, JSONL, returning promises
  and async iterables from queries), `FormData` and binary inputs
- the React and TanStack Query integrations (`@trpc/react-query`,
  `@trpc/tanstack-react-query`), Next.js helpers and server-side
  rendering utilities
- lazy routers (`lazy(() => import(...))`), `experimental_caller`,
  `.concat()` of procedure builders, `.errors()`, `responseMeta`, method
  override, `pathSeparator`, `maxBatchSize`, `retryLink`, `localLink`, and
  adapters for Express, Fastify, AWS Lambda and others
- the `restore-id` handshake, `maxDurationMs` and the client-side
  inactivity timeout of SSE. The original's client also uses the
  browser's `EventSource`, where this model reads the stream with `fetch`.
- the type-level details that only refine errors: input types that must
  be objects to be merged, the client type for subscriptions without
  callbacks (an async iterable)

## Tests

| File | What it proves |
| --- | --- |
| [test/procedures.test.ts](test/procedures.test.ts) | Validators of every kind (input and output types differing), merged inputs, output validation, error wrapping and `onError`, middleware order, context extension, failures as results, `getRawInput`, meta, `unstable_pipe`, a forgotten `next()`, nested and merged routers, immutable builders, subscriptions through the caller |
| [test/http.test.ts](test/http.test.ts) | Envelopes, `405` with `Allow`, `404`, `400` for invalid or malformed input, context from the request, lazy input parsing, endpoints, batching (order, `207`, common status, mutations, disabled), `errorFormatter`, stacks in development only, transformers on the wire, the SSE format, `tracked` ids and `lastEventId` from a header or the query, `serialized-error`, aborting on cancel, quiet end after an `AbortError`, pings |
| [test/client.test.ts](test/client.test.ts) | The typed proxy, `TRPCClientError` from server and network errors, abort, a missing terminating link, batching (one request, separate types, ticks, `maxItems`, `maxURLLength`, dropping aborted calls), transformers end to end, `loggerLink`, `splitLink`, custom links, subscriptions (order, tracked ids, connection states, unsubscribe stopping the generator, fatal and retryable errors, resuming after a dropped connection), a real `node:http` server |
| [test/types.test-d.ts](test/types.test-d.ts) | Input types from validators, context added by middlewares, meta, output validators, `return next()` enforced, the caller's types, `inferRouterInputs` / `inferRouterOutputs`, context inferred from `createContext`, the client mirroring the router, checked inputs, subscription events unwrapping `tracked`, error data typed by the formatter, the transformer option required or refused |
