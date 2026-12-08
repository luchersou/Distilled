/**
 * The procedure builder: `t.procedure.use(auth).input(schema).query(fn)`.
 *
 * Each call returns a *new* builder with one more thing in its `_def`, so a
 * partial chain can be saved and shared:
 *
 *   const protectedProcedure = t.procedure.use(isAuthed)
 *   protectedProcedure.input(...).mutation(...)   // both reuse the auth step
 *   protectedProcedure.query(...)
 *
 * The runtime is small: the `_def` is a list of middlewares, and
 * `.query()` appends the resolver and returns a function that runs the list.
 * The type parameters do the real work. Seven of them travel along the
 * chain, each call replacing one:
 *
 *   TContext           the root context, from initTRPC.context<T>()
 *   TMeta              the meta type, from initTRPC.meta<T>()
 *   TContextOverrides  what middlewares added to the context so far
 *   TInputIn/Out       what the client sends / what the resolver gets
 *   TOutputIn/Out      what the resolver returns / what the client gets
 */
import { getTRPCErrorFromUnknown, TRPCError } from './error.ts'
import {
  createInputMiddleware,
  createOutputMiddleware,
  middlewareMarker,
  type AnyMiddlewareFunction,
  type MiddlewareBuilder,
  type MiddlewareFunction,
  type MiddlewareResult,
} from './middleware.ts'
import { getParseFn, type inferParser, type Parser } from './parser.ts'
import type {
  AnyProcedure,
  MutationProcedure,
  ProcedureBuilderDef,
  ProcedureCallOptions,
  ProcedureType,
  QueryProcedure,
  SubscriptionProcedure,
} from './procedure.ts'
import type { DefaultValue, IntersectIfDefined, MaybePromise, Overwrite, Simplify, UnsetMarker } from './types.ts'

export interface ResolverOptions<TContext, TMeta, TContextOverrides, TInputOut> {
  ctx: Simplify<Overwrite<TContext, TContextOverrides>>
  input: TInputOut extends UnsetMarker ? undefined : TInputOut
  path: string
  type: ProcedureType
  meta: TMeta | undefined
  /** Aborted when the client goes away. Long work, and subscriptions, should watch it. */
  signal: AbortSignal | undefined
}

type ProcedureResolver<TContext, TMeta, TContextOverrides, TInputOut, TOutputIn, $Output> = (
  opts: ResolverOptions<TContext, TMeta, TContextOverrides, TInputOut>,
) => MaybePromise<DefaultValue<TOutputIn, $Output>>

export interface ProcedureBuilder<TContext, TMeta, TContextOverrides, TInputIn, TInputOut, TOutputIn, TOutputOut> {
  _def: ProcedureBuilderDef

  /** Adds an input validator. Several of them merge (objects only). */
  input<$Parser extends Parser>(
    schema: $Parser,
  ): ProcedureBuilder<
    TContext,
    TMeta,
    TContextOverrides,
    IntersectIfDefined<TInputIn, inferParser<$Parser>['in']>,
    IntersectIfDefined<TInputOut, inferParser<$Parser>['out']>,
    TOutputIn,
    TOutputOut
  >

  /** Adds an output validator: the resolver must return its `in` type, the client gets its `out`. */
  output<$Parser extends Parser>(
    schema: $Parser,
  ): ProcedureBuilder<TContext, TMeta, TContextOverrides, TInputIn, TInputOut, inferParser<$Parser>['in'], inferParser<$Parser>['out']>

  /** Static data that middlewares can read, such as `{ requiresAuth: true }`. */
  meta(meta: TMeta): ProcedureBuilder<TContext, TMeta, TContextOverrides, TInputIn, TInputOut, TOutputIn, TOutputOut>

  /** Adds a middleware. The context it passes to `next({ ctx })` is added to the type. */
  use<$ContextOverridesOut>(
    fn:
      | MiddlewareBuilder<Overwrite<TContext, TContextOverrides>, TMeta, $ContextOverridesOut, TInputOut>
      | MiddlewareFunction<TContext, TMeta, TContextOverrides, $ContextOverridesOut, TInputOut>,
  ): ProcedureBuilder<TContext, TMeta, Overwrite<TContextOverrides, $ContextOverridesOut>, TInputIn, TInputOut, TOutputIn, TOutputOut>

  query<$Output>(
    resolver: ProcedureResolver<TContext, TMeta, TContextOverrides, TInputOut, TOutputIn, $Output>,
  ): QueryProcedure<{ input: DefaultValue<TInputIn, void>; output: DefaultValue<TOutputOut, $Output>; meta: TMeta }>

  mutation<$Output>(
    resolver: ProcedureResolver<TContext, TMeta, TContextOverrides, TInputOut, TOutputIn, $Output>,
  ): MutationProcedure<{ input: DefaultValue<TInputIn, void>; output: DefaultValue<TOutputOut, $Output>; meta: TMeta }>

  /**
   * A subscription's resolver returns an async iterable, usually an
   * `async function*`. Each value it yields is an event for the client.
   */
  subscription<$Output extends AsyncIterable<unknown>>(
    resolver: ProcedureResolver<TContext, TMeta, TContextOverrides, TInputOut, TOutputIn, $Output>,
  ): SubscriptionProcedure<{ input: DefaultValue<TInputIn, void>; output: DefaultValue<TOutputOut, $Output>; meta: TMeta }>
}

export type AnyProcedureBuilder = ProcedureBuilder<any, any, any, any, any, any, any>

export function createBuilder<TContext, TMeta>(
  initDef: Partial<ProcedureBuilderDef> = {},
): ProcedureBuilder<TContext, TMeta, object, UnsetMarker, UnsetMarker, UnsetMarker, UnsetMarker> {
  const _def: ProcedureBuilderDef = { procedure: true, inputs: [], middlewares: [], ...initDef }

  // Every method copies `_def` and appends: builders are immutable values.
  const extend = (def: Partial<ProcedureBuilderDef>): AnyProcedureBuilder =>
    createBuilder({
      ..._def,
      ...def,
      inputs: [..._def.inputs, ...(def.inputs ?? [])],
      middlewares: [..._def.middlewares, ...(def.middlewares ?? [])],
    })

  const builder: AnyProcedureBuilder = {
    _def,
    input: (schema: Parser) => extend({ inputs: [schema], middlewares: [createInputMiddleware(getParseFn(schema))] }),
    output: (schema: Parser) => extend({ output: schema, middlewares: [createOutputMiddleware(getParseFn(schema))] }),
    meta: (meta: Record<string, unknown>) => extend({ meta: { ..._def.meta, ...meta } }),
    use: (fn: AnyMiddlewareFunction | MiddlewareBuilder<any, any, any, any>) =>
      extend({ middlewares: '_middlewares' in fn ? fn._middlewares : [fn] }),
    query: (resolver: AnyResolver) => createResolver(_def, 'query', resolver),
    mutation: (resolver: AnyResolver) => createResolver(_def, 'mutation', resolver),
    subscription: (resolver: AnyResolver) => createResolver(_def, 'subscription', resolver),
  }
  return builder
}

type AnyResolver = (opts: any) => unknown

/** The resolver becomes the last middleware: the one that never calls `next`. */
function createResolver(def: ProcedureBuilderDef, type: ProcedureType, resolver: AnyResolver): any {
  const resolveMiddleware: AnyMiddlewareFunction = async (opts) => {
    const data = await resolver(opts)
    return { marker: middlewareMarker, ok: true, data }
  }
  const finalDef = { ...def, type, middlewares: [...def.middlewares, resolveMiddleware], $types: null as any }

  async function procedure(opts: ProcedureCallOptions<unknown>): Promise<unknown> {
    const result = await callRecursive(0, finalDef.middlewares, finalDef.meta, opts)
    if (!result) {
      throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'No result from middlewares - did you forget to `return next()`?' })
    }
    if (!result.ok) throw result.error
    return result.data
  }
  procedure._def = finalDef
  return procedure as AnyProcedure
}

/**
 * Runs middleware `index`, giving it a `next` that runs `index + 1` with the
 * context merged and the input replaced. Errors become `{ ok: false }`
 * results on the way out, so an outer middleware (a logger, a timer) sees
 * the failure as a value and can still return it.
 */
async function callRecursive(
  index: number,
  middlewares: AnyMiddlewareFunction[],
  meta: unknown,
  opts: ProcedureCallOptions<any>,
): Promise<MiddlewareResult<unknown>> {
  try {
    const middleware = middlewares[index]!
    return await middleware({
      ...opts,
      meta,
      input: opts.input,
      next(nextOpts?: { ctx?: object; input?: unknown }) {
        return callRecursive(index + 1, middlewares, meta, {
          ...opts,
          ctx: nextOpts?.ctx ? { ...opts.ctx, ...nextOpts.ctx } : opts.ctx,
          input: nextOpts && 'input' in nextOpts ? nextOpts.input : opts.input,
        })
      },
    })
  } catch (cause) {
    return { marker: middlewareMarker, ok: false, error: getTRPCErrorFromUnknown(cause) }
  }
}
