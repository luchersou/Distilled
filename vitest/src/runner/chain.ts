/**
 * `test.skip`, `test.only.concurrent`, `describe.concurrent.each(...)`: the chain.
 *
 * Each property read returns a new function with one more flag set in its
 * context; calling it finally calls the real function with the flags as
 * `this`. So `test.concurrent.only('x', fn)` is `fn.call({ concurrent:
 * true, only: true }, 'x', fn)`. The order of the flags does not matter,
 * and every combination exists without being written down. This is
 * Vitest's `createChainable`, nearly line for line.
 */
export type ChainableFunction<T extends string, F extends (...args: any[]) => any, C = object> = F & {
  [K in T]: ChainableFunction<T, F, C>
} & C

export function createChainable<T extends string, Args extends any[], R>(
  keys: T[],
  fn: (this: Record<T, any>, ...args: Args) => R,
  context: Record<string, any> = {},
): ChainableFunction<T, (...args: Args) => R> {
  function create(ctx: Record<string, any>) {
    const chain = function (...args: Args) {
      return fn.apply(ctx as Record<T, any>, args)
    }
    // Static helpers attached to `fn` (each, skipIf, extend...) come along.
    Object.assign(chain, fn)
    Object.defineProperty(chain, 'chainContext', { value: ctx, enumerable: false })
    for (const key of keys) {
      Object.defineProperty(chain, key, { get: () => create({ ...ctx, [key]: true }) })
    }
    return chain
  }
  return create(context) as any
}
