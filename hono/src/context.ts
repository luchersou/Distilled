/**
 * The Context (`c`) is the one object every handler and middleware receives.
 *
 * It bundles the request (`c.req`), helpers that *create* responses
 * (`c.json`, `c.text`...), per-request typed variables (`c.set` / `c.get`),
 * and the response chosen so far (`c.res`). Sharing one object across the
 * whole middleware chain is what lets a middleware run code after
 * `await next()` and see — or change — the response the handler produced.
 */
import { HonoRequest } from './request.ts'
import type { RouteMatch } from './router/router.ts'
import type { AnyHandler, BlankEnv, Env, NotFoundHandler, TypedResponse } from './types.ts'

// `BodyInit` is a DOM type; deriving it from the Response constructor avoids pulling in the DOM lib.
type ResponseBody = ConstructorParameters<typeof Response>[0]

type Variables<E> = E extends { Variables: infer V } ? V : {}

export interface ContextOptions {
  readonly path: string
  readonly matches: ReadonlyArray<RouteMatch<AnyHandler>>
  readonly notFoundHandler: NotFoundHandler
}

export class Context<E extends Env = BlankEnv, P extends string = string> {
  readonly req: HonoRequest<P>
  /** Set when a handler threw, so `onError` and outer middleware can inspect it. */
  error: Error | undefined
  /** True once a response has been chosen for this request. */
  finalized = false

  #res: Response | undefined
  #status = 200
  #headers: Headers | undefined
  readonly #variables = new Map<PropertyKey, unknown>()
  readonly #notFoundHandler: NotFoundHandler

  constructor(request: Request, options: ContextOptions) {
    this.req = new HonoRequest<P>(request, options.path, options.matches)
    this.#notFoundHandler = options.notFoundHandler
  }

  get res(): Response {
    this.#res ??= new Response(null)
    return this.#res
  }

  set res(response: Response) {
    this.#res = response
    this.finalized = true
  }

  /** Default status for the next response helper call. */
  status(status: number): void {
    this.#status = status
  }

  /**
   * Sets a response header. Before a response exists the header is staged for
   * the next helper call; after one exists (in middleware, after `next()`) the
   * response is copied first, because a Response's headers may be immutable.
   */
  header(name: string, value: string): void {
    if (this.#res) {
      this.#res = new Response(this.#res.body, this.#res)
      this.#res.headers.set(name, value)
    } else {
      this.#headers ??= new Headers()
      this.#headers.set(name, value)
    }
  }

  set<K extends keyof Variables<E>>(key: K, value: Variables<E>[K]): void {
    this.#variables.set(key, value)
  }

  get<K extends keyof Variables<E>>(key: K): Variables<E>[K] {
    return this.#variables.get(key) as Variables<E>[K]
  }

  // -------------------------------------------------------------------------
  // Response helpers. They only *build* a Response; returning it from the
  // handler is what makes it the request's response.
  // -------------------------------------------------------------------------

  body(body: ResponseBody, status?: number): Response {
    return this.#newResponse(body, status)
  }

  text(text: string, status?: number): TypedResponse<string, 'text'> {
    return this.#newResponse(text, status, 'text/plain; charset=UTF-8') as TypedResponse<string, 'text'>
  }

  /** The body type `T` is kept in the return type; the RPC client reads it from there. */
  json<T>(data: T, status?: number): TypedResponse<T, 'json'> {
    return this.#newResponse(JSON.stringify(data), status, 'application/json') as TypedResponse<T, 'json'>
  }

  html(html: string, status?: number): TypedResponse<string, 'html'> {
    return this.#newResponse(html, status, 'text/html; charset=UTF-8') as TypedResponse<string, 'html'>
  }

  redirect(location: string, status = 302): Response {
    this.header('Location', location)
    return this.#newResponse(null, status)
  }

  /** Delegates to the app's (possibly customized) not-found handler. */
  notFound(): Response | Promise<Response> {
    return this.#notFoundHandler(this)
  }

  #newResponse(body: ResponseBody, status: number | undefined, contentType?: string): Response {
    const headers = new Headers(this.#headers)
    if (contentType && !headers.has('Content-Type')) {
      headers.set('Content-Type', contentType)
    }
    return new Response(body, { status: status ?? this.#status, headers })
  }
}
