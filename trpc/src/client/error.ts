/**
 * The error every client call rejects with, whatever went wrong: the server
 * answered with an error, the network failed, or the response was not tRPC.
 *
 * When the server answered, `shape` is the error shape it sent and `data`
 * its `data` field, typed from the router's `errorFormatter`:
 *
 *   catch (err) { if (isTRPCClientError<AppRouter>(err)) err.data?.code  // 'NOT_FOUND' | 'UNAUTHORIZED' | ...
 */
import type { AnyRouter, inferRouterError } from '../server/router.ts'
import { isObject } from '../server/types.ts'
import type { TRPCErrorResponse } from '../server/rpc.ts'

export class TRPCClientError<TRouter extends AnyRouter = AnyRouter> extends Error {
  readonly shape: inferRouterError<TRouter> | undefined
  readonly data: inferRouterError<TRouter>['data'] | undefined
  meta: Record<string, unknown> | undefined

  constructor(
    message: string,
    opts?: { result?: TRPCErrorResponse<inferRouterError<TRouter>>; cause?: unknown; meta?: Record<string, unknown> },
  ) {
    super(message, { cause: opts?.cause })
    this.name = 'TRPCClientError'
    this.shape = opts?.result?.error
    this.data = opts?.result?.error.data
    this.meta = opts?.meta
  }

  static from<TRouter extends AnyRouter>(cause: unknown, opts: { meta?: Record<string, unknown> } = {}): TRPCClientError<TRouter> {
    if (cause instanceof TRPCClientError) return cause
    if (isTRPCErrorResponse(cause)) return new TRPCClientError(cause.error.message, { ...opts, result: cause })
    const message = cause instanceof Error || (isObject(cause) && typeof cause.message === 'string') ? String(cause.message) : 'Unknown error'
    return new TRPCClientError(message, { ...opts, cause })
  }
}

export function isTRPCClientError<TRouter extends AnyRouter>(cause: unknown): cause is TRPCClientError<TRouter> {
  return cause instanceof TRPCClientError
}

function isTRPCErrorResponse(value: unknown): value is TRPCErrorResponse<any> {
  return isObject(value) && isObject(value.error) && typeof value.error.code === 'number' && typeof value.error.message === 'string'
}
