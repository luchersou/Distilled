import { describe, expect, it } from 'vitest'
import { Hono } from '../src/index.ts'

describe('request helpers', () => {
  it('reads params, query and headers', async () => {
    const app = new Hono()
    app.get('/posts/:id/comments/:commentId', (c) =>
      c.json({
        params: c.req.param(),
        id: c.req.param('id'),
        sort: c.req.query('sort'),
        query: c.req.query(),
        agent: c.req.header('User-Agent'),
      }),
    )

    const res = await app.request('/posts/1/comments/hello%20world?sort=desc&page=2', {
      headers: { 'User-Agent': 'vitest' },
    })
    expect(await res.json()).toEqual({
      params: { id: '1', commentId: 'hello world' },
      id: '1',
      sort: 'desc',
      query: { sort: 'desc', page: '2' },
      agent: 'vitest',
    })
  })

  it('lets middleware and handler both read the body', async () => {
    const app = new Hono()
    app.use(async (c, next) => {
      await c.req.json()
      await next()
    })
    app.post('/echo', async (c) => c.json(await c.req.json()))

    const res = await app.request('/echo', { method: 'POST', body: JSON.stringify({ a: 1 }) })
    expect(await res.json()).toEqual({ a: 1 })
  })

  it('gives each handler the params of its own route', async () => {
    const seen: unknown[] = []
    const app = new Hono()
    app.use('/users/*', async (c, next) => {
      seen.push(c.req.param())
      await next()
    })
    app.get('/users/:id', (c) => {
      seen.push(c.req.param())
      return c.text('ok')
    })

    await app.request('/users/7')
    expect(seen).toEqual([{}, { id: '7' }])
  })
})

describe('response helpers', () => {
  const app = new Hono()
  app.get('/text', (c) => c.text('hello'))
  app.get('/json', (c) => c.json({ ok: true }, 201))
  app.get('/html', (c) => c.html('<h1>hi</h1>'))
  app.get('/redirect', (c) => c.redirect('/text'))
  app.get('/staged', (c) => {
    c.status(418)
    c.header('X-Custom', 'yes')
    return c.text('teapot')
  })

  it.each([
    ['/text', 200, 'text/plain; charset=UTF-8', 'hello'],
    ['/json', 201, 'application/json', '{"ok":true}'],
    ['/html', 200, 'text/html; charset=UTF-8', '<h1>hi</h1>'],
  ])('%s', async (path, status, contentType, body) => {
    const res = await app.request(path)
    expect(res.status).toBe(status)
    expect(res.headers.get('Content-Type')).toBe(contentType)
    expect(await res.text()).toBe(body)
  })

  it('redirects', async () => {
    const res = await app.request('/redirect')
    expect(res.status).toBe(302)
    expect(res.headers.get('Location')).toBe('/text')
  })

  it('applies staged status and headers', async () => {
    const res = await app.request('/staged')
    expect(res.status).toBe(418)
    expect(res.headers.get('X-Custom')).toBe('yes')
  })
})
