/**
 * The simplest possible router: a list of routes, each compiled to a regular
 * expression, tested one by one.
 *
 * Adding a route is nearly free (no tree to update) and any pattern a regex
 * can express is supported, including wildcards in the middle of a path.
 * Matching is O(number of routes), which is fine for small apps and for
 * short-lived environments (serverless cold starts) where the app is rebuilt
 * on every request and startup cost matters more than per-request cost.
 */
import { METHOD_ALL, splitPath, type Params, type RouteMatch, type Router } from './router.ts'

interface CompiledRoute<T> {
  readonly method: string
  readonly regex: RegExp
  readonly paramNames: string[]
  readonly handler: T
}

export class LinearRouter<T> implements Router<T> {
  readonly name = 'LinearRouter'
  readonly #routes: CompiledRoute<T>[] = []

  add(method: string, path: string, handler: T): void {
    this.#routes.push({ method, handler, ...compilePath(path) })
  }

  match(method: string, path: string): RouteMatch<T>[] {
    const result: RouteMatch<T>[] = []
    // Iterating in insertion order gives registration order for free.
    for (const route of this.#routes) {
      if (route.method !== method && route.method !== METHOD_ALL) continue
      const captured = route.regex.exec(path)
      if (!captured) continue

      const params: Params = {}
      route.paramNames.forEach((name, i) => {
        params[name] = captured[i + 1]!
      })
      result.push([route.handler, params])
    }
    return result
  }
}

/** `'/users/:id/*'` -> `/^\/users\/([^/]+)(?:\/.*)?$/` with paramNames `['id']`. */
function compilePath(path: string): { regex: RegExp; paramNames: string[] } {
  const segments = splitPath(path)
  const paramNames: string[] = []
  let source = ''

  segments.forEach((segment, i) => {
    const isLast = i === segments.length - 1
    if (segment === '*') {
      // A trailing `/*` also matches the bare prefix (`/api/*` matches `/api`).
      source += isLast ? '(?:/.*)?' : '/.*'
    } else if (segment.startsWith(':')) {
      paramNames.push(segment.slice(1))
      source += '/([^/]+)'
    } else {
      source += `/${segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`
    }
  })

  return { regex: new RegExp(`^${source}$`), paramNames }
}
