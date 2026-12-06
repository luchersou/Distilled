import { describe, expect, it, vi } from 'vitest'
import { Hono, HTTPException, LinearRouter } from '../src/index.ts'

describe('app.fetch', () => {
  it('is a plain Web Standard function: Request in, Response out', async () => {
    const app = new Hono()
    app.get('/', (c) => c.text('hello'))

    const res = await app.fetch(new Request('http://example.com/'))
    expect(res).toBeInstanceOf(Response)
    expect(await res.text()).toBe('hello')
  })

  it('dispatches by method', async () => {
    const app = new Hono()
    app.get('/item', (c) => c.text('get'))
    app.post('/item', (c) => c.text('post'))
    app.all('/any', (c) => c.text(c.req.method))

    expect(await (await app.request('/item')).text()).toBe('get')
    expect(await (await app.request('/item', { method: 'POST' })).text()).toBe('post')
    expect(await (await app.request('/any', { method: 'DELETE' })).text()).toBe('DELETE')
  })

  it('accepts a custom router', async () => {
    const app = new Hono({ router: new LinearRouter() })
    app.get('/files/*/raw', (c) => c.text('raw'))

    expect(await (await app.request('/files/a/b/raw')).text()).toBe('raw')
  })
})

describe('not found', () => {
  it('returns 404 by default', async () => {
    const res = await new Hono().request('/missing')
    expect(res.status).toBe(404)
    expect(await res.text()).toBe('404 Not Found')
  })

  it('uses a custom handler, also from c.notFound()', async () => {
    const app = new Hono()
    app.notFound((c) => c.json({ error: 'nope' }, 404))
    app.get('/users/:id', (c) => (c.req.param('id') === '1' ? c.text('alice') : c.notFound()))

    expect(await (await app.request('/missing')).json()).toEqual({ error: 'nope' })
    expect(await (await app.request('/users/2')).json()).toEqual({ error: 'nope' })
  })

  it('is used when every matched handler calls next()', async () => {
    const app = new Hono()
    app.use(async (_c, next) => {
      await next()
    })
    expect((await app.request('/')).status).toBe(404)
  })
})

describe('errors', () => {
  it('turns unknown errors into a 500 without leaking details', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const app = new Hono()
    app.get('/', () => {
      throw new Error('database password is hunter2')
    })

    const res = await app.request('/')
    expect(res.status).toBe(500)
    expect(await res.text()).toBe('Internal Server Error')
    vi.restoreAllMocks()
  })

  it('turns HTTPException into its response', async () => {
    const app = new Hono()
    app.get('/', () => {
      throw new HTTPException(403, { message: 'Forbidden' })
    })

    const res = await app.request('/')
    expect(res.status).toBe(403)
    expect(await res.text()).toBe('Forbidden')
  })

  it('uses a custom error handler, and outer middleware still finish', async () => {
    const app = new Hono()
    app.onError((err, c) => c.json({ message: err.message }, 500))
    app.use(async (c, next) => {
      await next()
      c.header('X-Seen', String(c.error?.message))
    })
    app.get('/', () => {
      throw new Error('boom')
    })

    const res = await app.request('/')
    expect(await res.json()).toEqual({ message: 'boom' })
    expect(res.headers.get('X-Seen')).toBe('boom')
  })

  it('reports a handler that returned nothing', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const app = new Hono()
    app.get('/', (() => undefined) as never)

    expect((await app.request('/')).status).toBe(500)
    vi.restoreAllMocks()
  })
})

describe('composing apps', () => {
  it('mounts sub-apps with route()', async () => {
    const users = new Hono()
    users.get('/', (c) => c.text('list'))
    users.get('/:id', (c) => c.text(`user ${c.req.param('id')}`))

    const app = new Hono()
    app.route('/users', users)

    expect(await (await app.request('/users')).text()).toBe('list')
    expect(await (await app.request('/users/3')).text()).toBe('user 3')
  })

  it("keeps a sub-app's own error handler", async () => {
    const api = new Hono()
    api.onError((_err, c) => c.text('api error', 500))
    api.get('/fail', () => {
      throw new Error('x')
    })

    const app = new Hono()
    app.onError((_err, c) => c.text('app error', 500))
    app.route('/api', api)
    app.get('/fail', () => {
      throw new Error('y')
    })

    expect(await (await app.request('/api/fail')).text()).toBe('api error')
    expect(await (await app.request('/fail')).text()).toBe('app error')
  })

  it('prefixes routes with basePath()', async () => {
    const app = new Hono()
    const v1 = app.basePath('/v1')
    // Middleware must be registered before the handler: the chain runs in registration order.
    v1.use(async (c, next) => {
      await next()
      c.header('X-Version', '1')
    })
    v1.get('/status', (c) => c.text('ok'))

    const res = await app.request('/v1/status')
    expect(await res.text()).toBe('ok')
    expect(res.headers.get('X-Version')).toBe('1')
    expect((await app.request('/status')).status).toBe(404)
  })
})
