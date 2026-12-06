/**
 * The routing contract.
 *
 * Routing is the hottest path in a web framework, and the best data structure
 * depends on the app (few routes or thousands, static or dynamic). So Hono
 * does not hard-code one: the app talks to this tiny interface, and several
 * interchangeable implementations exist behind it.
 *
 * Note what `match` returns: not "the" handler, but *every* handler whose
 * route matches, in registration order. Middleware are just routes too (with
 * method ALL and usually a wildcard path), so this single list is the whole
 * middleware chain for the request.
 */

/** The pseudo-method used by `app.all()` and `app.use()`. */
export const METHOD_ALL = 'ALL'

export type Params = Record<string, string>

export type RouteMatch<T> = [handler: T, params: Params]

export interface Router<T> {
  readonly name: string
  add(method: string, path: string, handler: T): void
  match(method: string, path: string): RouteMatch<T>[]
}

/** Thrown by a router that cannot represent a route; SmartRouter relies on it. */
export class UnsupportedPathError extends Error {}

/**
 * `'/users/:id'` -> `['users', ':id']`, `'/'` -> `['']`, `'/a/'` -> `['a', '']`.
 * Trailing slashes are significant: `/a` and `/a/` are different paths.
 */
export function splitPath(path: string): string[] {
  if (path === '*') return ['*']
  return path.split('/').slice(1)
}

/** Joins a base path and a sub path: `('/api', '/users')` -> `'/api/users'`. */
export function mergePath(base: string, sub: string): string {
  const normalizedSub = sub.startsWith('/') ? sub : `/${sub}`
  if (normalizedSub === '/') return base
  if (base === '/') return normalizedSub
  return base.replace(/\/$/, '') + normalizedSub
}
