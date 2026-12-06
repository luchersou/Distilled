# Hono — conceptual model

A small, readable reimplementation of the core ideas behind
[**Hono**](https://github.com/honojs/hono), the small, fast web framework
built on Web Standards. It is meant to be studied, not used in production:
about 700 lines of code (about 1,100 with comments) that show how the real
framework works.

Original project: **https://github.com/honojs/hono**

## Architecture in one picture

```
Request (Web Standard)
   │  app.fetch(request)
   ▼
Hono ── router.match(method, path) ──► every matching handler, in registration order
   │                                    (middleware are routes too)
   ├─ new Context(request)              c.req, c.json(), c.set()/c.get(), c.res
   ▼
compose(handlers)    onion: logger → auth → handler → auth → logger
   │                 a throw → onError        nobody answered → notFound
   ▼
Response (Web Standard)

Types: each .get()/.post() adds the route to the app's Schema type
       → hc<typeof app>() builds a typed client from it
```

| Concept | Where |
| --- | --- |
| The app: route registration, `route()`, `basePath()`, `fetch` | [src/hono.ts](src/hono.ts) |
| Onion middleware (`next()`) | [src/compose.ts](src/compose.ts) |
| Context: response helpers and typed variables | [src/context.ts](src/context.ts) |
| Request wrapper: params, query, headers, body | [src/request.ts](src/request.ts) |
| `Router` contract | [src/router/router.ts](src/router/router.ts) |
| Trie-based router | [src/router/trie-router.ts](src/router/trie-router.ts) |
| Regex-list router | [src/router/linear-router.ts](src/router/linear-router.ts) |
| Router that picks the best of the above | [src/router/smart-router.ts](src/router/smart-router.ts) |
| Path params, typed responses, Schema types | [src/types.ts](src/types.ts) |
| `HTTPException` | [src/http-exception.ts](src/http-exception.ts) |
| Example middleware | [src/middleware/logger.ts](src/middleware/logger.ts) |
| RPC client (Proxy + types) | [src/client/client.ts](src/client/client.ts), [src/client/types.ts](src/client/types.ts) |
| Node.js adapter | [src/adapter/node-server.ts](src/adapter/node-server.ts) |

## Getting started

Requires **Node.js 22.18+**, so that `.ts` files run directly. There are no
runtime dependencies.

```bash
npm install
npm test          # runtime tests + type tests
npm run typecheck # tsc --noEmit
npm run example   # starts a real server and calls it through the RPC client
```

## API

### The app

```ts
import { Hono } from './src/index.ts'

const app = new Hono()

app.get('/', (c) => c.text('Hello!'))
app.get('/users/:id', (c) => c.json({ id: c.req.param('id') }))

// Web Standard entry point: Request in, Response out.
const res = await app.fetch(new Request('http://localhost/users/1'))
```

| Member | Description |
| --- | --- |
| `new Hono<Env>(options?)` | Creates an app. `options.router` replaces the default `SmartRouter([TrieRouter, LinearRouter])`. |
| `get` / `post` / `put` / `delete` / `patch` / `all` `(path, [middleware,] handler)` | Registers a route. Returns the app, with the route added to its type. |
| `use([path,] ...middleware)` | Registers middleware for every path (`*`) or for a pattern such as `/api/*`. |
| `route(path, subApp)` | Copies a sub-app's routes under a prefix. |
| `basePath(path)` | Returns a view of the app that registers every route under `path`. |
| `onError(handler)` | Replaces the error handler. By default an `HTTPException` becomes its own response, and any other error becomes a `500`. |
| `notFound(handler)` | Replaces the 404 handler. |
| `fetch(request)` | Handles a request. This is the only thing a runtime needs. |
| `request(path \| Request, init?)` | Test helper. Calls `fetch` without a server. |

**Paths:** a path can have static segments (`/about`), named params
(`/users/:id`) and a wildcard (`/static/*`). A wildcard at the end also matches
the bare prefix, so `/static/*` matches `/static`. Trailing slashes matter:
`/a` and `/a/` are different paths.

**Order:** all matching handlers run in the order they were registered, so
register middleware **before** the routes it should wrap.

### Context (`c`)

| Member | Description |
| --- | --- |
| `c.req.param(name?)` | One route param, or all of them. Names are type-checked against the path. |
| `c.req.query(name?)` | One query string value, or all of them. |
| `c.req.header(name)` | A request header. |
| `c.req.json<T>()` / `c.req.text()` | The body. It is cached, so middleware and handler can both read it. |
| `c.req.raw` | The original `Request`. |
| `c.text(body, status?)` / `c.json(data, status?)` / `c.html(body, status?)` / `c.body(body, status?)` | Build a response. The handler must **return** it. |
| `c.redirect(location, status = 302)` | Redirect response. |
| `c.notFound()` | Runs the app's not-found handler. |
| `c.status(code)` / `c.header(name, value)` | Set the status and headers for the next response. After `await next()`, `c.header` changes the response that was already produced. |
| `c.set(key, value)` / `c.get(key)` | Per-request variables, typed by the app's `Env`. |
| `c.res` / `c.error` | The response so far, and the error a handler threw (if any). |

### Middleware

```ts
app.use(async (c, next) => {
  const start = Date.now()
  await next()                              // runs the rest of the chain
  c.header('X-Response-Time', `${Date.now() - start}ms`)
})

app.use('/admin/*', async (c, next) => {
  if (c.req.header('Authorization') !== 'secret') {
    return c.text('Unauthorized', 401)      // returning without next() stops the chain
  }
  await next()
})
```

A built-in example is `logger(print?)`, which logs `<-- GET /path` on the way
in and `--> GET /path 200 3ms` on the way out.

### Typed variables

```ts
type Env = { Variables: { user: { id: number } } }

const app = new Hono<Env>()
app.use(async (c, next) => {
  c.set('user', { id: 1 })                  // value is type-checked
  await next()
})
app.get('/me', (c) => c.json(c.get('user'))) // typed as { id: number }
```

### Errors

```ts
import { HTTPException } from './src/index.ts'

app.get('/admin', () => {
  throw new HTTPException(403, { message: 'Forbidden' })  // → 403 "Forbidden"
})
app.onError((err, c) => c.json({ message: err.message }, 500))
```

An error is handled at the level where it was thrown. Outer middleware still
finish normally and can read `c.error`.

### Routers

```ts
interface Router<T> {
  add(method: string, path: string, handler: T): void
  match(method: string, path: string): [handler: T, params: Params][]
}
```

| Router | How it matches | Trade-off |
| --- | --- | --- |
| `TrieRouter` | Walks a tree of path segments | Cost depends on path depth, not route count. A `*` is only allowed at the end of a path. |
| `LinearRouter` | Tests a list of regexes in order | Adding a route is free and any pattern works, but cost grows with the number of routes. |
| `SmartRouter([...])` | On the first request, uses the first candidate that accepts every route | You get the fastest router that fits the app. No routes can be added after the first request. |

### RPC client

```ts
import { hc } from './src/index.ts'

// Server: chain the calls so `typeof app` keeps every route.
const app = new Hono()
  .get('/users/:id', (c) => c.json({ id: Number(c.req.param('id')), name: 'Alice' }))
  .post('/users', async (c) => c.json({ created: true }, 201))

// Client: only the *type* of the app is shared, no code is generated.
const client = hc<typeof app>('http://localhost:3000')

const res = await client.users[':id'].$get({ param: { id: '1' } })
const user = await res.json()               // { id: number; name: string }

await client.users.$post({ json: { name: 'Bob' } })
```

| Call argument | Meaning |
| --- | --- |
| `param` | Values for `:params`. Required, and type-checked, when the path has any. |
| `query` | Query string values. |
| `json` | Sent as a JSON body. |
| 2nd argument | A normal `RequestInit` (headers, signal…). |

The path `/` is reached as `client.index`. `hc(url, { fetch: app.request })`
calls an app in-process, which is useful in tests.

**Limitation (shared with the real Hono):** the output type comes from the
`c.json(...)` calls in the handler. If a handler can also return an untyped
`Response`, such as `c.notFound()` or `c.text()`, TypeScript merges the two
and the output type becomes `unknown`. In routes used by the client, return
`c.json({ error: '...' }, 404)` instead.

### Node.js adapter

```ts
import { serve } from './src/adapter/node-server.ts'

serve(app, { port: 3000 }, (info) => console.log(`Listening on ${info.port}`))
```

The adapter converts Node's `IncomingMessage` into a `Request` and the
`Response` back into a `ServerResponse`. This is the only runtime-specific
code in the model. Runtimes like Workers, Deno and Bun call `app.fetch`
directly.

## What this model leaves out

This model covers only the core of Hono. It does not include:

- `RegExpRouter` (all routes compiled into one regex) and `PatternRouter`
- the validator and the input types it gives the RPC client (zod and friends)
- JSX, `c.render`, streaming, Server-Sent Events and WebSockets
- the built-in middleware (CORS, JWT, ETag…) except `logger`
- helpers (cookies, connection info…), optional params (`:id?`) and regex params (`:id{[0-9]+}`)
- `HEAD` handling, `executionCtx`, adapters for other runtimes, and `mount`
- status codes in the client types, and JSON serialization types (for example `Date` → `string`)

## Tests

| File | What it proves |
| --- | --- |
| [test/router.test.ts](test/router.test.ts) | One shared suite for all three routers, plus where they differ |
| [test/middleware.test.ts](test/middleware.test.ts) | Onion order, short-circuiting, path-scoped middleware, typed variables, `logger` |
| [test/context.test.ts](test/context.test.ts) | Params, query, headers, body caching, every response helper |
| [test/hono.test.ts](test/hono.test.ts) | `fetch`, method dispatch, 404, error handling, `route()` and `basePath()` |
| [test/client.test.ts](test/client.test.ts) | The RPC client in-process and over a real Node HTTP server |
| [test/types.test-d.ts](test/types.test-d.ts) | Param types, typed variables, the Schema, and the client's types, with `expectTypeOf` and `@ts-expect-error` |
