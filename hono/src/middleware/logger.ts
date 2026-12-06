/**
 * The canonical onion middleware: it does something on the way in, awaits
 * the rest of the chain, then does something on the way out — by which time
 * `c.res` holds the final response, even if a handler threw.
 */
import type { MiddlewareHandler } from '../types.ts'

export function logger(print: (line: string) => void = console.log): MiddlewareHandler {
  return async (c, next) => {
    const start = performance.now()
    print(`<-- ${c.req.method} ${c.req.path}`)

    await next()

    const elapsed = Math.round(performance.now() - start)
    print(`--> ${c.req.method} ${c.req.path} ${c.res.status} ${elapsed}ms`)
  }
}
