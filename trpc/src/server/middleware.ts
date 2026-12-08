/**
 * Middlewares: an onion around the resolver.
 *
 *   auth ─► next() ─► input validator ─► next() ─► resolver
 *     ◄──── result ◄──────────────────── result ◄──┘
 *
 * A middleware gets `ctx`, `input`, `path`, `type`, `meta` and `next`. It
 * must return what `next()` returned (or throw). `next({ ctx: { user } })`
 * adds to the context for everything after it, and the *type* of that
 * argument becomes part of the procedure's type: after an auth middleware,
 * the resolver's `ctx.user` is non-nullable. The runtime is a recursive call
 * over an array; all the cleverness is in the types.
 *
 * Input and output validation are middlewares too. Each `.input()` adds one
 * that parses the raw input and passes the result on as `input`.
 */
import { TRPCError } from './error.ts'
import type { ParseFn } from './parser.ts'
import type { ProcedureType } from './procedure.ts'
import { isObject, type Overwrite, type Simplify } from './types.ts'

/**
 * A middleware can only produce a result by calling `next()`. The marker,
 * a branded string, makes returning anything else a type error, so
 * forgetting `return next()` is caught at compile time.
 */
export const middlewareMarker = 'middlewareMarker' as 'middlewareMarker' & { __brand: 'middlewareMarker' }
type MiddlewareMarker = typeof middlewareMarker

// The type parameter is phantom: it carries the context overrides from
// `next({ ctx })` to `.use()`, which reads them back by inference.
export interface MiddlewareOKResult<_TContextOverride> {
  readonly marker: MiddlewareMarker
  ok: true
  data: unknown
}
export interface MiddlewareErrorResult<_TContextOverride> {
  readonly marker: MiddlewareMarker
  ok: false
  error: TRPCError
}
export type MiddlewareResult<TContextOverride> =
  | MiddlewareOKResult<TContextOverride>
  | MiddlewareErrorResult<TContextOverride>

export type GetRawInputFn = () => Promise<unknown>

export type MiddlewareFunction<TContext, TMeta, TContextOverridesIn, $ContextOverridesOut, TInputOut> = (opts: {
  ctx: Simplify<Overwrite<TContext, TContextOverridesIn>>
  type: ProcedureType
  path: string
  /** The input as the validators before this middleware left it. */
  input: TInputOut
  getRawInput: GetRawInputFn
  meta: TMeta | undefined
  signal: AbortSignal | undefined
  next: {
    (): Promise<MiddlewareResult<TContextOverridesIn>>
    <$ContextOverride>(opts: { ctx?: $ContextOverride; input?: unknown }): Promise<MiddlewareResult<$ContextOverride>>
  }
}) => Promise<MiddlewareResult<$ContextOverridesOut>>

export type AnyMiddlewareFunction = MiddlewareFunction<any, any, any, any, any>

/** A reusable middleware, as `t.middleware(fn)` returns it. */
export interface MiddlewareBuilder<TContext, TMeta, TContextOverrides, TInputOut> {
  /** A new middleware that runs this one, then `fn`, which sees the context this one set. */
  unstable_pipe<$ContextOverridesOut>(
    fn:
      | MiddlewareFunction<TContext, TMeta, TContextOverrides, $ContextOverridesOut, TInputOut>
      | MiddlewareBuilder<Overwrite<TContext, TContextOverrides>, TMeta, $ContextOverridesOut, TInputOut>,
  ): MiddlewareBuilder<TContext, TMeta, Overwrite<TContextOverrides, $ContextOverridesOut>, TInputOut>
  _middlewares: AnyMiddlewareFunction[]
}

export type AnyMiddlewareBuilder = MiddlewareBuilder<any, any, any, any>

export function createMiddlewareFactory<TContext, TMeta, TInputOut = unknown>() {
  function createMiddlewareInner(middlewares: AnyMiddlewareFunction[]): AnyMiddlewareBuilder {
    return {
      _middlewares: middlewares,
      unstable_pipe(fnOrBuilder: AnyMiddlewareFunction | AnyMiddlewareBuilder) {
        const piped = '_middlewares' in fnOrBuilder ? fnOrBuilder._middlewares : [fnOrBuilder]
        return createMiddlewareInner([...middlewares, ...piped])
      },
    }
  }
  return function createMiddleware<$ContextOverrides>(
    fn: MiddlewareFunction<TContext, TMeta, object, $ContextOverrides, TInputOut>,
  ): MiddlewareBuilder<TContext, TMeta, $ContextOverrides, TInputOut> {
    return createMiddlewareInner([fn])
  }
}

/**
 * The middleware `.input(schema)` adds. It parses the *raw* input, so each
 * validator sees what the client sent, and merges objects, so
 * `.input(z.object({ id })).input(z.object({ title }))` gives `{ id, title }`.
 */
export function createInputMiddleware<TInput>(parse: ParseFn<TInput>): AnyMiddlewareFunction {
  return async function inputValidatorMiddleware(opts) {
    let parsed: TInput
    try {
      parsed = await parse(await opts.getRawInput())
    } catch (cause) {
      // A bad input is the client's fault: 400, with the validator's error as cause.
      throw cause instanceof TRPCError ? cause : new TRPCError({ code: 'BAD_REQUEST', cause })
    }
    const input = isObject(opts.input) && isObject(parsed) ? { ...opts.input, ...parsed } : parsed
    return opts.next({ input })
  }
}

/** The middleware `.output(schema)` adds: it checks what the rest of the chain returned. */
export function createOutputMiddleware<TOutput>(parse: ParseFn<TOutput>): AnyMiddlewareFunction {
  return async function outputValidatorMiddleware({ next }) {
    const result = await next()
    if (!result.ok) return result
    try {
      return { ...result, data: await parse(result.data) }
    } catch (cause) {
      // A bad output is the server's fault: 500, never the client's.
      throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'Output validation failed', cause })
    }
  }
}
