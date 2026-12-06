import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { serve } from '../src/adapter/node-server.ts'
import { hc, Hono } from '../src/index.ts'

function createApp() {
  const users = [{ id: 1, name: 'Alice' }]

  // Routes are chained so `typeof app` carries the full schema.
  return new Hono()
    .get('/', (c) => c.json({ name: 'demo api' }))
    .get('/users', (c) => c.json({ users, page: c.req.query('page') ?? '1' }))
    .get('/users/:id', (c) => {
      const user = users.find((u) => u.id === Number(c.req.param('id')))
      return user ? c.json(user) : c.json({ error: 'not found' }, 404)
    })
    .post('/users', async (c) => {
      const body = await c.req.json<{ name: string }>()
      return c.json({ id: users.length + 1, name: body.name }, 201)
    })
}

describe('hc against app.request (no server)', () => {
  const app = createApp()
  const client = hc<typeof app>('http://localhost', { fetch: app.request })

  it('calls the index route', async () => {
    const res = await client.index.$get()
    expect(await res.json()).toEqual({ name: 'demo api' })
  })

  it('sends query params', async () => {
    const res = await client.users.$get({ query: { page: '2' } })
    expect(await res.json()).toEqual({ users: [{ id: 1, name: 'Alice' }], page: '2' })
  })

  it('fills path params', async () => {
    const ok = await client.users[':id'].$get({ param: { id: '1' } })
    expect(ok.status).toBe(200)
    expect(await ok.json()).toEqual({ id: 1, name: 'Alice' })

    const missing = await client.users[':id'].$get({ param: { id: '99' } })
    expect(missing.status).toBe(404)
  })

  it('sends a JSON body', async () => {
    const res = await client.users.$post({ json: { name: 'Bob' } })
    expect(res.status).toBe(201)
    expect(await res.json()).toEqual({ id: 2, name: 'Bob' })
  })

  it('is not mistaken for a promise', async () => {
    // `await` looks for `.then`; the proxy must not provide one.
    const awaited: unknown = await (client as unknown as Promise<unknown>)
    expect(typeof awaited).toBe('function')
  })
})

describe('hc against a real Node server', () => {
  const app = createApp()
  let server: ReturnType<typeof serve>
  let baseUrl = ''

  beforeAll(async () => {
    await new Promise<void>((resolve) => {
      server = serve(app, { port: 0, hostname: '127.0.0.1' }, (info: AddressInfo) => {
        baseUrl = `http://127.0.0.1:${info.port}`
        resolve()
      })
    })
  })

  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())))

  it('round-trips over HTTP', async () => {
    const client = hc<typeof app>(baseUrl)

    const created = await client.users.$post({ json: { name: 'Carol' } })
    expect(await created.json()).toEqual({ id: 2, name: 'Carol' })

    const user = await client.users[':id'].$get({ param: { id: '1' } })
    expect(user.headers.get('Content-Type')).toBe('application/json')
    expect(await user.json()).toEqual({ id: 1, name: 'Alice' })
  })
})
