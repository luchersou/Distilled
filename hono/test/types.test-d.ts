/**
 * Type tests, checked by the TypeScript compiler (never executed).
 * Each `@ts-expect-error` asserts that the next line does NOT compile.
 */
import { describe, expectTypeOf, it } from 'vitest'
import { hc, Hono, type ClientResponse, type ParamKeys } from '../src/index.ts'

describe('path params', () => {
  it('extracts param names from a path', () => {
    expectTypeOf<ParamKeys<'/users/:id/posts/:postId'>>().toEqualTypeOf<'id' | 'postId'>()
    expectTypeOf<ParamKeys<'/about'>>().toEqualTypeOf<never>()
  })

  it('types c.req.param() from the route path', () => {
    new Hono().get('/users/:id/posts/:postId', (c) => {
      expectTypeOf(c.req.param('id')).toEqualTypeOf<string>()
      expectTypeOf(c.req.param()).toEqualTypeOf<{ id: string; postId: string }>()
      // @ts-expect-error no such param in this route
      c.req.param('name')
      return c.text('ok')
    })
  })

  it('includes params from basePath', () => {
    new Hono().basePath('/orgs/:org').get('/repos/:repo', (c) => {
      expectTypeOf(c.req.param()).toEqualTypeOf<{ org: string; repo: string }>()
      return c.text('ok')
    })
  })
})

describe('environment variables', () => {
  it('types c.set and c.get', () => {
    new Hono<{ Variables: { user: { id: number } } }>().get('/', (c) => {
      c.set('user', { id: 1 })
      expectTypeOf(c.get('user')).toEqualTypeOf<{ id: number }>()
      // @ts-expect-error wrong value type
      c.set('user', 'alice')
      // @ts-expect-error unknown variable
      c.get('session')
      return c.text('ok')
    })
  })
})

describe('schema', () => {
  it('accumulates every chained route', () => {
    const app = new Hono()
      .get('/posts', (c) => c.json([{ id: 1 }]))
      .post('/posts/:id/like', (c) => c.json({ liked: true }))

    type Schema = NonNullable<(typeof app)['__schema']>
    expectTypeOf<Schema['/posts']['$get']>().toEqualTypeOf<{ input: {}; output: { id: number }[] }>()
    expectTypeOf<Schema['/posts/:id/like']['$post']>().toEqualTypeOf<{
      input: { param: { id: string } }
      output: { liked: boolean }
    }>()
  })

  it('records only JSON responses as output', () => {
    const app = new Hono().get('/text', (c) => c.text('hi'))
    type Schema = NonNullable<(typeof app)['__schema']>
    expectTypeOf<Schema['/text']['$get']['output']>().toEqualTypeOf<unknown>()
  })

  it('prefixes sub-app routes mounted with route()', () => {
    const users = new Hono().get('/:id', (c) => c.json({ id: c.req.param('id') }))
    const app = new Hono().route('/users', users)

    type Schema = NonNullable<(typeof app)['__schema']>
    expectTypeOf<keyof Schema>().toEqualTypeOf<'/users/:id'>()
  })
})

describe('RPC client', () => {
  const app = new Hono()
    .get('/', (c) => c.json({ name: 'api' }))
    .get('/users/:id', (c) => c.json({ id: Number(c.req.param('id')), name: 'Alice' }))
    .post('/users', (c) => c.json({ created: true }, 201))
  const client = hc<typeof app>('http://localhost')

  it('mirrors the route tree as nested properties', () => {
    expectTypeOf(client.index.$get).toBeFunction()
    expectTypeOf(client.users[':id'].$get).toBeFunction()
    expectTypeOf(client.users.$post).toBeFunction()
    // @ts-expect-error no GET /users route
    client.users.$get
    // @ts-expect-error no such path
    client.posts
  })

  it('types the response body', () => {
    expectTypeOf(client.users[':id'].$get({ param: { id: '1' } })).resolves.toEqualTypeOf<
      ClientResponse<{ id: number; name: string }>
    >()
    expectTypeOf(client.index.$get()).resolves.toEqualTypeOf<ClientResponse<{ name: string }>>()
  })

  it('requires path params', () => {
    // @ts-expect-error param is required
    client.users[':id'].$get()
    // @ts-expect-error wrong param name
    client.users[':id'].$get({ param: { userId: '1' } })
  })

  it('unions the outputs of a handler with several JSON responses', () => {
    const multi = new Hono().get('/maybe/:id', (c) =>
      c.req.param('id') === '1' ? c.json({ found: true as const }) : c.json({ error: 'missing' }, 404),
    )
    const multiClient = hc<typeof multi>('http://localhost')
    expectTypeOf(multiClient.maybe[':id'].$get({ param: { id: '1' } })).resolves.toEqualTypeOf<
      ClientResponse<{ found: true } | { error: string }>
    >()
  })

  it('loses the output when a handler may also return an untyped Response', () => {
    // TypedResponse is a subtype of Response, so TypeScript folds the union
    // `TypedResponse<X> | Response` into `Response`. Like the real Hono, prefer
    // `c.json(..., 404)` over `c.notFound()` in routes used by the client.
    const app = new Hono().get('/u/:id', (c) => (c.req.param('id') === '1' ? c.json({ a: 1 }) : c.notFound()))
    type Schema = NonNullable<(typeof app)['__schema']>
    expectTypeOf<Schema['/u/:id']['$get']['output']>().toEqualTypeOf<unknown>()
  })
})
