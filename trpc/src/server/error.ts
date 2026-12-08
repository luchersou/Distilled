/**
 * TRPCError, and how any thrown value becomes the error shape a client sees.
 *
 *   throw new TRPCError({ code: 'NOT_FOUND' })   ─┐
 *   throw new Error('db down')                    ├─► getTRPCErrorFromUnknown ─► TRPCError
 *   input validation fails                       ─┘          │
 *                                                            ▼
 *                         default shape { code, message, data: { code, httpStatus, path, stack? } }
 *                                                            │ errorFormatter (yours, typed)
 *                                                            ▼
 *                                                   the shape sent on the wire
 *
 * Anything that is not a TRPCError is an INTERNAL_SERVER_ERROR. The original
 * error is kept as `cause`, so the formatter can expose details on purpose
 * (a validation library's issues, for example) and nothing leaks by default.
 */
import { JSONRPC2_TO_HTTP_CODE, TRPC_ERROR_CODES_BY_KEY, type TRPC_ERROR_CODE_KEY, type TRPCErrorShape } from './rpc.ts'
import type { ProcedureType } from './procedure.ts'

export class TRPCError extends Error {
  readonly code: TRPC_ERROR_CODE_KEY
  declare readonly cause: Error | undefined

  constructor(opts: { code: TRPC_ERROR_CODE_KEY; message?: string; cause?: unknown }) {
    const cause = getCauseFromUnknown(opts.cause)
    super(opts.message ?? cause?.message ?? opts.code, { cause })
    this.code = opts.code
    this.name = 'TRPCError'
  }
}

function getCauseFromUnknown(cause: unknown): Error | undefined {
  if (cause instanceof Error) return cause
  if (cause === undefined || cause === null || typeof cause === 'function') return undefined
  // `throw 'oops'` or `throw { reason }`: wrap it so `cause` is always an Error.
  return Object.assign(new Error(typeof cause === 'object' && 'message' in cause ? String(cause.message) : String(cause)), cause)
}

export function getTRPCErrorFromUnknown(cause: unknown): TRPCError {
  if (cause instanceof TRPCError) return cause
  const error = new TRPCError({ code: 'INTERNAL_SERVER_ERROR', cause })
  // Keep the original stack: it points at the bug, ours would point here.
  if (cause instanceof Error && cause.stack) error.stack = cause.stack
  return error
}

export interface DefaultErrorData {
  code: TRPC_ERROR_CODE_KEY
  httpStatus: number
  path?: string
  stack?: string
}

export interface DefaultErrorShape extends TRPCErrorShape<DefaultErrorData> {}

export interface ErrorFormatterOptions<TContext> {
  error: TRPCError
  type: ProcedureType | 'unknown'
  path: string | undefined
  input: unknown
  /** Undefined if the error happened before the context was created. */
  ctx: TContext | undefined
  /** The default shape, to extend or replace. */
  shape: DefaultErrorShape
}

export type ErrorFormatter<TContext, TShape extends TRPCErrorShape> = (opts: ErrorFormatterOptions<TContext>) => TShape

export const defaultFormatter: ErrorFormatter<unknown, DefaultErrorShape> = ({ shape }) => shape

export function getErrorShape(opts: {
  config: { errorFormatter: ErrorFormatter<any, any>; isDev: boolean }
  error: TRPCError
  type: ProcedureType | 'unknown'
  path: string | undefined
  input: unknown
  ctx: unknown
}): TRPCErrorShape {
  const { config, error, path } = opts
  const shape: DefaultErrorShape = {
    message: error.message,
    code: TRPC_ERROR_CODES_BY_KEY[error.code],
    data: { code: error.code, httpStatus: JSONRPC2_TO_HTTP_CODE[error.code] },
  }
  // Stacks help in development and leak internals in production.
  if (config.isDev && typeof error.stack === 'string') shape.data.stack = error.stack
  if (typeof path === 'string') shape.data.path = path
  return config.errorFormatter({ ...opts, shape })
}
