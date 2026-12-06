/**
 * A thin wrapper over the standard `Request`.
 *
 * It does not replace the Web API (`c.req.raw` is the original Request);
 * it adds the conveniences a router knows about — route params — plus a few
 * shortcuts, and caches the body so middleware and handler can both read it.
 */
import type { AnyHandler, ParamKeys, Simplify } from './types.ts'
import type { Params, RouteMatch } from './router/router.ts'

export class HonoRequest<P extends string = string> {
  readonly raw: Request
  readonly path: string

  /**
   * Which handler of the matched chain is running. Params belong to a route,
   * and a middleware on `/api/*` has different params than the handler on
   * `/api/users/:id`, so `param()` must know whose params to return.
   * `compose` updates this before calling each handler.
   */
  routeIndex = 0

  readonly #matches: ReadonlyArray<RouteMatch<AnyHandler>>
  #url: URL | undefined
  #bodyText: Promise<string> | undefined

  constructor(raw: Request, path: string, matches: ReadonlyArray<RouteMatch<AnyHandler>>) {
    this.raw = raw
    this.path = path
    this.#matches = matches
  }

  get method(): string {
    return this.raw.method
  }

  get url(): string {
    return this.raw.url
  }

  /** `param('id')` is typed from the route's path: only real param names compile. */
  param<K extends ParamKeys<P>>(key: K): string
  param(): Simplify<Record<ParamKeys<P>, string>>
  param(key?: string): string | Params | undefined {
    const params = this.#matches[this.routeIndex]?.[1] ?? {}
    if (key !== undefined) {
      const value = params[key]
      return value === undefined ? undefined : decodeURIComponent(value)
    }
    return Object.fromEntries(Object.entries(params).map(([k, v]) => [k, decodeURIComponent(v)]))
  }

  query(key: string): string | undefined
  query(): Record<string, string>
  query(key?: string): string | undefined | Record<string, string> {
    this.#url ??= new URL(this.raw.url)
    if (key !== undefined) return this.#url.searchParams.get(key) ?? undefined
    return Object.fromEntries(this.#url.searchParams)
  }

  header(name: string): string | undefined {
    return this.raw.headers.get(name) ?? undefined
  }

  /** A Request body is a stream and can be consumed only once; caching the text lifts that limit. */
  text(): Promise<string> {
    this.#bodyText ??= this.raw.text()
    return this.#bodyText
  }

  async json<T = unknown>(): Promise<T> {
    return JSON.parse(await this.text()) as T
  }
}
