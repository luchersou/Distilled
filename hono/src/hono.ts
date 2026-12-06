/**
 * The application.
 *
 * At runtime a Hono app is small: a router full of handlers, two fallback
 * handlers (error / not found) and a `fetch` function. `fetch(Request) ->
 * Response` is the Web Standard signature used by Cloudflare Workers, Deno,
 * Bun and service workers, which is why the same app runs on all of them —
 * and on Node through a small adapter (see adapter/node-server.ts).
 *
 * Most of the complexity in this file is in the *types*. Every route method
 * returns the app with a bigger `Schema` type parameter, so a chain of
 * `.get(...).post(...)` produces a type that describes the whole API. The
 * RPC client (client/client.ts) is built entirely from that type.
 */
import { compose } from './compose.ts'
import { Context } from './context.ts'
import { HTTPException } from './http-exception.ts'
import { LinearRouter } from './router/linear-router.ts'
import { mergePath, METHOD_ALL, type Router } from './router/router.ts'
import { SmartRouter } from './router/smart-router.ts'
import { TrieRouter } from './router/trie-router.ts'
import type {
  AddRoute,
  AnyHandler,
  BlankEnv,
  Env,
  ErrorHandler,
  Handler,
  MergePath,
  MiddlewareHandler,
  NotFoundHandler,
  PrefixSchema,
} from './types.ts'

const METHODS = ['get', 'post', 'put', 'delete', 'patch', 'all'] as const
type Method = (typeof METHODS)[number]

/**
 * The type of `app.get`, `app.post`, ... One overload per handler count,
 * because TypeScript cannot infer a different type for the last element of
 * a rest parameter (the real Hono has overloads for up to 10 handlers).
 */
export interface HandlerInterface<E extends Env, M extends Method, S, BasePath extends string> {
  <P extends string, R extends Response>(
    path: P,
    handler: Handler<E, MergePath<BasePath, P>, R>,
  ): Hono<E, AddRoute<S, M, MergePath<BasePath, P>, R>, BasePath>

  <P extends string, R extends Response>(
    path: P,
    middleware: MiddlewareHandler<E, MergePath<BasePath, P>>,
    handler: Handler<E, MergePath<BasePath, P>, R>,
  ): Hono<E, AddRoute<S, M, MergePath<BasePath, P>, R>, BasePath>
}

export interface RouteData {
  readonly method: string
  readonly path: string
  readonly handler: AnyHandler
}

export interface HonoOptions {
  /** Defaults to a SmartRouter choosing between TrieRouter and LinearRouter. */
  readonly router?: Router<AnyHandler>
}

const defaultNotFound: NotFoundHandler = (c) => c.text('404 Not Found', 404)

const defaultOnError: ErrorHandler = (err, c) => {
  if (err instanceof HTTPException) return err.getResponse()
  console.error(err)
  return c.text('Internal Server Error', 500)
}

/**
 * Type parameters:
 *   E        — the environment (typed `c.get` / `c.set` variables)
 *   S        — the schema: every route registered so far (type-level only)
 *   BasePath — the prefix added to every route of this instance
 */
export class Hono<E extends Env = BlankEnv, S = {}, BasePath extends string = '/'> {
  // Assigned in the constructor; `declare` gives them their precise types.
  declare get: HandlerInterface<E, 'get', S, BasePath>
  declare post: HandlerInterface<E, 'post', S, BasePath>
  declare put: HandlerInterface<E, 'put', S, BasePath>
  declare delete: HandlerInterface<E, 'delete', S, BasePath>
  declare patch: HandlerInterface<E, 'patch', S, BasePath>
  declare all: HandlerInterface<E, 'all', S, BasePath>

  /** Type-only: lets `hc<typeof app>` read the schema. Never set at runtime. */
  declare readonly __schema?: S

  readonly router: Router<AnyHandler>
  /** Every registered route, kept so `app.route()` can copy them into a parent app. */
  routes: RouteData[] = []

  #basePath = '/'
  #notFoundHandler: NotFoundHandler = defaultNotFound
  #errorHandler: ErrorHandler = defaultOnError

  constructor(options: HonoOptions = {}) {
    this.router = options.router ?? new SmartRouter([new TrieRouter(), new LinearRouter()])

    // All route methods do the same thing with a different HTTP method, so
    // they are generated. The returned `this` is the same object at runtime;
    // only its *type* grows (see HandlerInterface).
    for (const method of METHODS) {
      const register = (path: string, ...handlers: AnyHandler[]) => {
        const httpMethod = method === 'all' ? METHOD_ALL : method.toUpperCase()
        for (const handler of handlers) this.#addRoute(httpMethod, path, handler)
        return this
      }
      ;(this as unknown as Record<Method, typeof register>)[method] = register
    }
  }

  /** Middleware for every path (`use(mw)`) or a path pattern (`use('/api/*', mw)`). */
  use(...handlers: MiddlewareHandler<E>[]): Hono<E, S, BasePath>
  use(path: string, ...handlers: MiddlewareHandler<E>[]): Hono<E, S, BasePath>
  use(first: string | MiddlewareHandler<E>, ...rest: MiddlewareHandler<E>[]): Hono<E, S, BasePath> {
    const [path, handlers] = typeof first === 'string' ? [first, rest] : ['*', [first, ...rest]]
    for (const handler of handlers) this.#addRoute(METHOD_ALL, path, handler as AnyHandler)
    return this
  }

  /**
   * Mounts another app under a prefix. Its routes are copied into this app's
   * router, so at request time there is still a single flat route list and a
   * single match — sub-apps cost nothing per request.
   */
  route<SubPath extends string, SubE extends Env, SubS, SubBase extends string>(
    path: SubPath,
    app: Hono<SubE, SubS, SubBase>,
  ): Hono<E, S & PrefixSchema<SubS, MergePath<BasePath, SubPath>>, BasePath> {
    const subErrorHandler = app.#errorHandler
    for (const route of app.routes) {
      // Keep the sub-app's own error handler for its routes, if it set one.
      const handler: AnyHandler =
        subErrorHandler === defaultOnError
          ? route.handler
          : async (c, next) => {
              try {
                return await route.handler(c, next)
              } catch (error) {
                if (!(error instanceof Error)) throw error
                return subErrorHandler(error, c)
              }
            }
      this.#addRoute(route.method, mergePath(path, route.path), handler)
    }
    return this as Hono<E, any, BasePath>
  }

  /** Returns a view of this app whose routes are all registered under `path`. */
  basePath<SubPath extends string>(path: SubPath): Hono<E, S, MergePath<BasePath, SubPath>> {
    const clone = new Hono<E, S, MergePath<BasePath, SubPath>>({ router: this.router })
    clone.routes = this.routes // shared: routes added through the clone belong to this app too
    clone.#basePath = mergePath(this.#basePath, path)
    clone.#notFoundHandler = this.#notFoundHandler
    clone.#errorHandler = this.#errorHandler
    return clone
  }

  onError(handler: ErrorHandler<E>): Hono<E, S, BasePath> {
    this.#errorHandler = handler
    return this
  }

  notFound(handler: NotFoundHandler<E>): Hono<E, S, BasePath> {
    this.#notFoundHandler = handler
    return this
  }

  /**
   * The whole request lifecycle. An arrow function, so it can be passed
   * around detached from the app (`export default { fetch: app.fetch }`).
   */
  fetch = async (request: Request): Promise<Response> => {
    const path = new URL(request.url).pathname
    const matches = this.router.match(request.method, path)
    const c = new Context<E>(request, { path, matches, notFoundHandler: this.#notFoundHandler })

    await compose(matches, this.#errorHandler, this.#notFoundHandler)(c)

    if (!c.finalized) {
      const error = new Error('Context is not finalized. Did you forget to return a Response or `await next()`?')
      return this.#errorHandler(error, c)
    }
    return c.res
  }

  /** Test helper: sends a request to the app without any server. */
  request = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    if (input instanceof Request) return this.fetch(init ? new Request(input, init) : input)
    return this.fetch(new Request(new URL(input, 'http://localhost'), init))
  }

  #addRoute(method: string, path: string, handler: AnyHandler): void {
    const fullPath = mergePath(this.#basePath, path)
    this.router.add(method, fullPath, handler)
    this.routes.push({ method, path: fullPath, handler })
  }
}
