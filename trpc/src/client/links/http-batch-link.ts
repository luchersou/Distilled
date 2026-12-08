/**
 * `httpBatchLink`: operations of the same type made in the same tick share
 * one HTTP request.
 *
 *   client.a.query(); client.b.query()   ──►   GET /trpc/a,b?batch=1&input={"0":..,"1":..}
 *                                        ◄──   [{ result: ... }, { error: ... }]
 *
 * Queries batch with queries and mutations with mutations, since they use
 * different HTTP methods. The response is an array in the same order, and
 * each item settles its own call: one failing call does not fail the others.
 */
import { observable } from '../../server/observable.ts'
import type { ProcedureType } from '../../server/procedure.ts'
import type { AnyRouter } from '../../server/router.ts'
import { transformResult } from '../../server/transformer.ts'
import { TRPCClientError } from '../error.ts'
import { dataLoader, type BatchLoader } from './data-loader.ts'
import { getUrl, httpRequest, resolveHeaders, resolveHTTPLinkOptions, type HTTPLinkOptions } from './http-utils.ts'
import type { Operation, TRPCLink } from './types.ts'

export type HTTPBatchLinkOptions<TRouter extends AnyRouter> = HTTPLinkOptions<TRouter> & {
  /** Split a batch whose GET URL would be longer than this. */
  maxURLLength?: number
  /** Split a batch with more operations than this. */
  maxItems?: number
}

interface BatchResult {
  json: unknown
  response: Response
}

export function httpBatchLink<TRouter extends AnyRouter>(opts: HTTPBatchLinkOptions<TRouter>): TRPCLink<TRouter> {
  const resolved = resolveHTTPLinkOptions(opts)
  const maxURLLength = opts.maxURLLength ?? Infinity
  const maxItems = opts.maxItems ?? Infinity

  return () => {
    const batchLoader = (type: ProcedureType): BatchLoader<Operation, BatchResult> => ({
      validate(ops) {
        if (ops.length > maxItems) return false
        if (maxURLLength === Infinity) return true
        const url = getUrl({ ...resolved, type, path: ops.map((op) => op.path).join(','), inputs: ops.map((op) => op.input) })
        return url.length <= maxURLLength
      },
      async fetch(ops, signal) {
        const res = await httpRequest({
          ...resolved,
          type,
          path: ops.map((op) => op.path).join(','),
          inputs: ops.map((op) => op.input),
          headers: await resolveHeaders(opts.headers, ops),
          signal,
        })
        // An error before any call ran (bad batch, server misconfigured) is
        // one object, not an array: it applies to every call.
        const items = Array.isArray(res.json) ? res.json : ops.map(() => res.json)
        return items.map((json) => ({ json, response: res.response }))
      },
    })

    // One queue per client and type, created once: this is why links have a setup step.
    const loaders = { query: dataLoader(batchLoader('query')), mutation: dataLoader(batchLoader('mutation')) }

    return ({ op }) =>
      observable((observer) => {
        if (op.type === 'subscription') {
          throw new Error('Subscriptions are unsupported by `httpBatchLink` - use `httpSubscriptionLink` or `wsLink`')
        }
        const { promise, cancel } = loaders[op.type].load(op)
        const onAbort = () => cancel()
        op.signal?.addEventListener('abort', onAbort)
        let done = false

        promise
          .then((res) => {
            done = true
            const transformed = transformResult(res.json, resolved.transformer.output)
            if (!transformed.ok) {
              observer.error(TRPCClientError.from(transformed.error, { meta: { response: res.response } }))
              return
            }
            observer.next({ result: transformed.result, context: { response: res.response } })
            observer.complete()
          })
          .catch((cause) => {
            done = true
            observer.error(TRPCClientError.from(cause))
          })

        return () => {
          op.signal?.removeEventListener('abort', onAbort)
          if (!done) cancel()
        }
      })
  }
}
