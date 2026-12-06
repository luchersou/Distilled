/**
 * A router that picks the best router for the app's actual routes.
 *
 * It only records routes at first. On the first `match`, it tries each
 * candidate in order of preference, giving it every route; the first one
 * that does not throw UnsupportedPathError wins and handles all requests
 * from then on. The app gets the fastest router that can express all of its
 * routes, without the user having to know which one that is.
 *
 * Because the choice is made once, routes cannot be added after the first
 * request (the real Hono has the same rule).
 */
import { UnsupportedPathError, type RouteMatch, type Router } from './router.ts'

export class SmartRouter<T> implements Router<T> {
  readonly name = 'SmartRouter'
  readonly #candidates: ReadonlyArray<Router<T>>
  readonly #routes: [method: string, path: string, handler: T][] = []
  #active: Router<T> | undefined

  constructor(candidates: ReadonlyArray<Router<T>>) {
    this.#candidates = candidates
  }

  /** The router that was chosen, once the first request has been matched. */
  get activeRouter(): Router<T> | undefined {
    return this.#active
  }

  add(method: string, path: string, handler: T): void {
    if (this.#active) {
      throw new Error('Cannot add a route after the router has started matching requests.')
    }
    this.#routes.push([method, path, handler])
  }

  match(method: string, path: string): RouteMatch<T>[] {
    this.#active ??= this.#choose()
    return this.#active.match(method, path)
  }

  #choose(): Router<T> {
    for (const router of this.#candidates) {
      try {
        for (const [method, path, handler] of this.#routes) {
          router.add(method, path, handler)
        }
        return router
      } catch (error) {
        if (error instanceof UnsupportedPathError) continue
        throw error
      }
    }
    throw new Error('No candidate router supports all of the routes.')
  }
}
