/**
 * `hc` — the RPC client.
 *
 * The types (client/types.ts) describe a nested object with one property per
 * path segment. At runtime no such object exists: a Proxy records each
 * property access as a path segment, and when the chain is finally *called*
 * (`client.users[':id'].$get(...)`) it turns the recorded segments into a URL
 * and an HTTP method and performs a plain `fetch`.
 *
 * Types and runtime are fully independent: the types come from the server
 * app's type, the runtime only needs a base URL.
 */
import type { Hono } from '../hono.ts'
import type { Client, ClientRequestArgs } from './types.ts'

type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

export interface ClientOptions {
  /** Custom fetch, e.g. `app.request` to call an app in-process in tests. */
  readonly fetch?: FetchLike
}

type SchemaOf<App> = App extends Hono<any, any, any> ? NonNullable<App['__schema']> : never

export function hc<App extends Hono<any, any, any>>(
  baseUrl: string,
  options: ClientOptions = {},
): Client<SchemaOf<App>> {
  const fetcher = options.fetch ?? fetch

  const call = (segments: string[], args: ClientRequestArgs & { param?: Record<string, string> } = {}, init: RequestInit = {}) => {
    const method = segments.at(-1)!.slice(1).toUpperCase() // '$get' -> 'GET'
    const pathSegments = segments.slice(0, -1).filter((segment, i, all) => !(segment === 'index' && i === all.length - 1))

    const path = pathSegments
      .map((segment) => (segment.startsWith(':') ? encodeURIComponent(args.param?.[segment.slice(1)] ?? '') : segment))
      .join('/')
    const url = new URL(`${baseUrl.replace(/\/$/, '')}/${path}`)
    for (const [key, value] of Object.entries(args.query ?? {})) url.searchParams.set(key, value)

    const headers = new Headers(init.headers)
    let body: string | undefined
    if (args.json !== undefined) {
      body = JSON.stringify(args.json)
      headers.set('Content-Type', 'application/json')
    }
    return fetcher(url, { ...init, method, headers, body })
  }

  return createProxy([], call) as Client<SchemaOf<App>>
}

function createProxy(segments: string[], call: (segments: string[], ...args: any[]) => Promise<Response>): unknown {
  // The target is a function so the proxy can be both read from and called.
  return new Proxy(() => {}, {
    get(_target, key) {
      // Without this, `await client.users` would look for `.then`, treat the
      // proxy as a promise, and hang.
      if (typeof key !== 'string' || key === 'then') return undefined
      return createProxy([...segments, key], call)
    },
    apply(_target, _thisArg, args) {
      return call(segments, ...args)
    },
  })
}
