/**
 * Runs a chain of handlers as an "onion".
 *
 *   logger ─► auth ─► handler
 *   logger ◄─ auth ◄─┘
 *
 * Each handler gets `next`, a function that runs the rest of the chain and
 * resolves when it is done. Code before `await next()` runs on the way in,
 * code after it runs on the way out, with the response already in `c.res`.
 * A handler that returns a Response without calling `next` short-circuits
 * the chain (that is how an auth middleware rejects a request).
 */
import type { Context } from './context.ts'
import type { RouteMatch } from './router/router.ts'
import type { AnyHandler, ErrorHandler, NotFoundHandler } from './types.ts'

export function compose(
  matches: ReadonlyArray<RouteMatch<AnyHandler>>,
  onError: ErrorHandler,
  onNotFound: NotFoundHandler,
): (c: Context<any, any>) => Promise<void> {
  return async (c) => {
    let lastIndex = -1

    async function dispatch(i: number): Promise<void> {
      // Calling next() twice would run the downstream handlers twice.
      if (i <= lastIndex) throw new Error('next() called multiple times')
      lastIndex = i

      const match = matches[i]
      if (!match) {
        // We ran off the end of the chain: every handler called next(), so no
        // route actually answered. That is a 404.
        if (!c.finalized) c.res = await onNotFound(c)
        return
      }

      c.req.routeIndex = i
      try {
        const response = await match[0](c, () => dispatch(i + 1))
        // The innermost response wins. An outer middleware that wants to
        // replace it must assign `c.res` explicitly.
        if (response && !c.finalized) c.res = response
      } catch (error) {
        if (!(error instanceof Error)) throw error
        // Handled here, at the level that threw, so outer middleware still
        // complete normally (a logger still logs the 500).
        c.error = error
        c.res = await onError(error, c)
      }
    }

    await dispatch(0)
  }
}
