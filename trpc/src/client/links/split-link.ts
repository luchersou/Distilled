/**
 * `splitLink`: routes each operation to one of two chains.
 *
 *   splitLink({
 *     condition: (op) => op.type === 'subscription',
 *     true: httpSubscriptionLink({ url }),
 *     false: httpBatchLink({ url }),
 *   })
 *
 * Each side is its own chain of links, set up once, here.
 */
import type { AnyRouter } from '../../server/router.ts'
import { createChain, type Operation, type TRPCLink } from './types.ts'

export function splitLink<TRouter extends AnyRouter>(opts: {
  condition: (op: Operation) => boolean
  true: TRPCLink<TRouter> | TRPCLink<TRouter>[]
  false: TRPCLink<TRouter> | TRPCLink<TRouter>[]
}): TRPCLink<TRouter> {
  return (runtime) => {
    const yes = [opts.true].flat().map((link) => link(runtime))
    const no = [opts.false].flat().map((link) => link(runtime))
    return ({ op }) => createChain({ op, links: opts.condition(op) ? yes : no })
  }
}
