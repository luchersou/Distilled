import { describe, expect, it } from 'vitest'
import { Hono, logger } from '../src/index.ts'

describe('onion middleware', () => {
  it('runs code before and after next() in nested order', async () => {
    const order: string[] = []
    const app = new Hono()
    app.use(async (_c, next) => {
      order.push('outer in')
      await next()
      order.push('outer out')
    })
    app.use(async (_c, next) => {
      order.push('inner in')
      await next()
      order.push('inner out')
    })
    app.get('/', (c) => {
      order.push('handler')
      return c.text('ok')
    })

    await app.request('/')
    expect(order).toEqual(['outer in', 'inner in', 'handler', 'inner out', 'outer out'])
  })

  it('lets middleware change the response after the handler', async () => {
    const app = new Hono()
    app.use(async (c, next) => {
      await next()
      c.header('X-Response-Time', '1ms')
    })
    app.get('/', (c) => c.text('ok'))

    const res = await app.request('/')
    expect(res.headers.get('X-Response-Time')).toBe('1ms')
    expect(await res.text()).toBe('ok')
  })

  it('short-circuits when a middleware returns without calling next()', async () => {
    const app = new Hono()
    let handlerRan = false
    app.use('/admin/*', async (c, next) => {
      if (c.req.header('Authorization') !== 'secret') return c.text('Unauthorized', 401)
      await next()
    })
    app.get('/admin/panel', (c) => {
      handlerRan = true
      return c.text('panel')
    })

    expect((await app.request('/admin/panel')).status).toBe(401)
    expect(handlerRan).toBe(false)

    const ok = await app.request('/admin/panel', { headers: { Authorization: 'secret' } })
    expect(await ok.text()).toBe('panel')
  })

  it('only runs middleware whose path matches', async () => {
    const app = new Hono()
    app.use('/api/*', async (c, next) => {
      await next()
      c.header('X-Api', 'yes')
    })
    app.get('/api/a', (c) => c.text('a'))
    app.get('/b', (c) => c.text('b'))

    expect((await app.request('/api/a')).headers.get('X-Api')).toBe('yes')
    expect((await app.request('/b')).headers.get('X-Api')).toBeNull()
  })

  it('passes typed variables from middleware to handlers', async () => {
    const app = new Hono<{ Variables: { user: string } }>()
    app.use(async (c, next) => {
      c.set('user', 'alice')
      await next()
    })
    app.get('/me', (c) => c.text(c.get('user')))

    expect(await (await app.request('/me')).text()).toBe('alice')
  })

  it('rejects calling next() twice', async () => {
    const app = new Hono()
    app.use(async (_c, next) => {
      await next()
      await next()
    })
    app.get('/', (c) => c.text('ok'))

    const res = await app.request('/')
    expect(res.status).toBe(500)
  })

  it('logger logs the way in and the way out', async () => {
    const lines: string[] = []
    const app = new Hono()
    app.use(logger((line) => lines.push(line)))
    app.get('/hello', (c) => c.text('hi'))

    await app.request('/hello')
    expect(lines[0]).toBe('<-- GET /hello')
    expect(lines[1]).toMatch(/^--> GET \/hello 200 \d+ms$/)
  })
})
