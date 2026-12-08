/**
 * `httpLink`: one HTTP request per operation. The simplest terminating link.
 */
import { observable } from '../../server/observable.ts'
import type { AnyRouter } from '../../server/router.ts'
import { transformResult } from '../../server/transformer.ts'
import { TRPCClientError } from '../error.ts'
import { httpRequest, resolveHeaders, resolveHTTPLinkOptions, type HTTPLinkOptions, type HTTPResult } from './http-utils.ts'
import type { TRPCLink } from './types.ts'

export function httpLink<TRouter extends AnyRouter>(opts: HTTPLinkOptions<TRouter>): TRPCLink<TRouter> {
  const resolved = resolveHTTPLinkOptions(opts)
  return () =>
    ({ op }) =>
      observable((observer) => {
        if (op.type === 'subscription') {
          throw new Error('Subscriptions are unsupported by `httpLink` - use `httpSubscriptionLink` or `wsLink`')
        }
        // Cancelling the observable (unsubscribe) aborts the fetch.
        const abort = new AbortController()
        const signal = op.signal ? AbortSignal.any([op.signal, abort.signal]) : abort.signal
        let done = false
        let res: HTTPResult | undefined

        resolveHeaders(opts.headers, [op])
          .then((headers) => httpRequest({ ...resolved, type: op.type, path: op.path, input: op.input, headers, signal }))
          .then((result) => {
            res = result
            done = true
            const transformed = transformResult(result.json, resolved.transformer.output)
            if (!transformed.ok) {
              observer.error(TRPCClientError.from(transformed.error, { meta: { response: result.response } }))
              return
            }
            observer.next({ result: transformed.result, context: { response: result.response } })
            observer.complete()
          })
          .catch((cause) => {
            done = true
            observer.error(TRPCClientError.from(cause, { meta: { response: res?.response } }))
          })

        return () => {
          if (!done) abort.abort()
        }
      })
}
