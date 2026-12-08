/**
 * `loggerLink`: a link that does no I/O. It logs the operation going up
 * and each result coming down, with the time it took, and passes both
 * through unchanged. The shape of every non-terminating link.
 */
import { observable } from '../../server/observable.ts'
import type { AnyRouter } from '../../server/router.ts'
import type { TRPCClientError } from '../error.ts'
import type { Operation, OperationResultEnvelope, TRPCLink } from './types.ts'

export type LoggerLinkEntry<TRouter extends AnyRouter> =
  | { direction: 'up'; op: Operation }
  | {
      direction: 'down'
      op: Operation
      result: OperationResultEnvelope<unknown, TRPCClientError<TRouter>> | TRPCClientError<TRouter>
      elapsedMs: number
    }

function defaultLogger(entry: LoggerLinkEntry<AnyRouter>) {
  const { direction, op } = entry
  const arrow = direction === 'up' ? '>>' : '<<'
  const tail = direction === 'up' ? op.input : entry.result
  console.log(`${arrow} ${op.type} #${op.id} ${op.path}${direction === 'down' ? ` (${entry.elapsedMs}ms)` : ''}`, tail)
}

export function loggerLink<TRouter extends AnyRouter>(
  opts: {
    logger?: (entry: LoggerLinkEntry<TRouter>) => void
    /** Log only some operations, such as errors in production. */
    enabled?: (entry: LoggerLinkEntry<TRouter>) => boolean
  } = {},
): TRPCLink<TRouter> {
  const logger = opts.logger ?? defaultLogger
  const log = (entry: LoggerLinkEntry<TRouter>) => {
    if (opts.enabled?.(entry) ?? true) logger(entry)
  }
  return () =>
    ({ op, next }) =>
      observable((observer) => {
        const start = Date.now()
        log({ direction: 'up', op })
        return next(op).subscribe({
          next(result) {
            log({ direction: 'down', op, result, elapsedMs: Date.now() - start })
            observer.next(result)
          },
          error(err) {
            log({ direction: 'down', op, result: err, elapsedMs: Date.now() - start })
            observer.error(err)
          },
          complete: () => observer.complete(),
        })
      })
}
