import { describe, expect, it } from 'vitest'
import { LinearRouter } from '../src/router/linear-router.ts'
import { METHOD_ALL, UnsupportedPathError, type Router } from '../src/router/router.ts'
import { SmartRouter } from '../src/router/smart-router.ts'
import { TrieRouter } from '../src/router/trie-router.ts'

/**
 * Every router must behave the same way, so they all run one shared suite
 * (the real Hono does the same). Handlers are plain strings here.
 */
const routers: Array<[string, () => Router<string>]> = [
  ['TrieRouter', () => new TrieRouter()],
  ['LinearRouter', () => new LinearRouter()],
  ['SmartRouter', () => new SmartRouter([new TrieRouter(), new LinearRouter()])],
]

describe.each(routers)('%s', (_name, createRouter) => {
  it('matches static paths and methods', () => {
    const router = createRouter()
    router.add('GET', '/', 'root')
    router.add('GET', '/hello', 'get hello')
    router.add('POST', '/hello', 'post hello')

    expect(router.match('GET', '/')).toEqual([['root', {}]])
    expect(router.match('GET', '/hello')).toEqual([['get hello', {}]])
    expect(router.match('POST', '/hello')).toEqual([['post hello', {}]])
    expect(router.match('GET', '/nope')).toEqual([])
    expect(router.match('PUT', '/hello')).toEqual([])
  })

  it('treats trailing slashes as significant', () => {
    const router = createRouter()
    router.add('GET', '/hello', 'hello')

    expect(router.match('GET', '/hello/')).toEqual([])
  })

  it('captures named params', () => {
    const router = createRouter()
    router.add('GET', '/users/:id', 'user')
    router.add('GET', '/users/:userId/posts/:postId', 'post')

    expect(router.match('GET', '/users/42')).toEqual([['user', { id: '42' }]])
    expect(router.match('GET', '/users/42/posts/7')).toEqual([['post', { userId: '42', postId: '7' }]])
    expect(router.match('GET', '/users/')).toEqual([])
  })

  it('matches trailing wildcards, including the bare prefix', () => {
    const router = createRouter()
    router.add('GET', '/static/*', 'static')

    expect(router.match('GET', '/static')).toEqual([['static', {}]])
    expect(router.match('GET', '/static/css/site.css')).toEqual([['static', {}]])
    expect(router.match('GET', '/other')).toEqual([])
  })

  it('returns every matching handler in registration order', () => {
    const router = createRouter()
    router.add(METHOD_ALL, '*', 'logger')
    router.add(METHOD_ALL, '/api/*', 'auth')
    router.add('GET', '/api/users/me', 'me')
    router.add('GET', '/api/users/:id', 'user')

    expect(router.match('GET', '/api/users/me')).toEqual([
      ['logger', {}],
      ['auth', {}],
      ['me', {}],
      ['user', { id: 'me' }],
    ])
    expect(router.match('POST', '/api/users/me')).toEqual([
      ['logger', {}],
      ['auth', {}],
    ])
  })
})

describe('router differences', () => {
  it('TrieRouter rejects a wildcard in the middle of a path', () => {
    expect(() => new TrieRouter().add('GET', '/files/*/raw', 'raw')).toThrow(UnsupportedPathError)
  })

  it('LinearRouter supports a wildcard in the middle of a path', () => {
    const router = new LinearRouter<string>()
    router.add('GET', '/files/*/raw', 'raw')

    expect(router.match('GET', '/files/a/b/raw')).toEqual([['raw', {}]])
  })

  it('SmartRouter prefers TrieRouter and falls back when a route is unsupported', () => {
    const simple = new SmartRouter<string>([new TrieRouter(), new LinearRouter()])
    simple.add('GET', '/users/:id', 'user')
    simple.match('GET', '/users/1')
    expect(simple.activeRouter?.name).toBe('TrieRouter')

    const complex = new SmartRouter<string>([new TrieRouter(), new LinearRouter()])
    complex.add('GET', '/users/:id', 'user')
    complex.add('GET', '/files/*/raw', 'raw')
    expect(complex.match('GET', '/files/x/raw')).toEqual([['raw', {}]])
    expect(complex.activeRouter?.name).toBe('LinearRouter')
  })

  it('SmartRouter refuses new routes once it has chosen', () => {
    const router = new SmartRouter<string>([new TrieRouter()])
    router.match('GET', '/')
    expect(() => router.add('GET', '/late', 'late')).toThrow()
  })
})
