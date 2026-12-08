/**
 * Routers: nested objects of procedures, flattened by path.
 *
 *   t.router({                          _def.procedures (flat, for lookup)
 *     health: proc,                       'health'
 *     post: t.router({                    'post.byId'
 *       byId: proc,                       'post.create'
 *       create: proc,
 *     }),                               _def.record (nested, for types and callers)
 *   })                                    { health, post: { byId, create } }
 *
 * The HTTP handler receives `post.byId` as a string and needs the flat map.
 * The caller and the client walk the nested record (at the type level, for
 * the client). A router nested in another is unwrapped into its record, so
 * the final tree has no routers in it, only plain objects and procedures.
 */
import { getTRPCErrorFromUnknown, TRPCError, type ErrorFormatter } from './error.ts'
import type { AnyProcedure, inferProcedureInput, inferProcedureOutput, ProcedureType } from './procedure.ts'
import { createRecursiveProxy } from './proxy.ts'
import type { TRPCErrorShape } from './rpc.ts'
import type { CombinedDataTransformer } from './transformer.ts'
import type { MaybePromise } from './types.ts'

/** The types `initTRPC` fixes once for the whole app. */
export interface RootTypes {
  ctx: object
  meta: object
  errorShape: TRPCErrorShape
  /** Whether a transformer is set; the client's types depend on it. */
  transformer: boolean
}
export type AnyRootTypes = RootTypes

export interface SSEConfig {
  /** Send a `ping` event this often, so proxies don't close an idle stream. */
  ping?: { enabled: boolean; intervalMs?: number }
}

export interface RootConfig<TRoot extends AnyRootTypes> {
  /** Phantom, like a procedure's `$types`: `null` at runtime. */
  $types: TRoot
  transformer: CombinedDataTransformer
  errorFormatter: ErrorFormatter<TRoot['ctx'], TRoot['errorShape']>
  isDev: boolean
  sse?: SSEConfig | undefined
}

export interface RouterRecord {
  [key: string]: AnyProcedure | RouterRecord
}

export interface RouterDef<TRoot extends AnyRootTypes, TRecord extends RouterRecord> {
  _config: RootConfig<TRoot>
  router: true
  procedures: Record<string, AnyProcedure>
  record: TRecord
}

export interface Router<TRoot extends AnyRootTypes, TRecord extends RouterRecord> {
  _def: RouterDef<TRoot, TRecord>
  createCaller: RouterCaller<TRoot, TRecord>
}

/** A router also exposes its record: `appRouter.post.byId` is the procedure. */
export type BuiltRouter<TRoot extends AnyRootTypes, TRecord extends RouterRecord> = Router<TRoot, TRecord> & TRecord

export type AnyRouter = Router<any, any>

export type inferRouterRootTypes<TRouter extends AnyRouter> = TRouter['_def']['_config']['$types']
export type inferRouterContext<TRouter extends AnyRouter> = inferRouterRootTypes<TRouter>['ctx']
export type inferRouterError<TRouter extends AnyRouter> = inferRouterRootTypes<TRouter>['errorShape']

export type CreateRouterOptions = {
  [key: string]: AnyProcedure | AnyRouter | CreateRouterOptions
}

/** The record a `router({...})` call produces: nested routers replaced by their records. */
export type DecorateCreateRouterOptions<TOptions extends CreateRouterOptions> = {
  [K in keyof TOptions]: TOptions[K] extends AnyProcedure
    ? TOptions[K]
    : TOptions[K] extends Router<any, infer $Record>
      ? $Record
      : TOptions[K] extends CreateRouterOptions
        ? DecorateCreateRouterOptions<TOptions[K]>
        : never
}

// These keys would make a router look like a promise or a function.
const reservedWords = ['then', 'call', 'apply']

function isRouter(value: unknown): value is AnyRouter {
  return typeof value === 'object' && value !== null && '_def' in value && (value as AnyRouter)._def.router === true
}

function isProcedure(value: unknown): value is AnyProcedure {
  return typeof value === 'function'
}

export function createRouterFactory<TRoot extends AnyRootTypes>(config: RootConfig<TRoot>) {
  return function createRouter<TInput extends CreateRouterOptions>(
    input: TInput,
  ): BuiltRouter<TRoot, DecorateCreateRouterOptions<TInput>> {
    const reserved = Object.keys(input).filter((key) => reservedWords.includes(key))
    if (reserved.length > 0) throw new Error(`Reserved words used in \`router({})\` call: ${reserved.join(', ')}`)

    const procedures: Record<string, AnyProcedure> = Object.create(null)

    function step(from: CreateRouterOptions | RouterRecord, path: string[]): RouterRecord {
      const aggregate: RouterRecord = Object.create(null)
      for (const [key, item] of Object.entries(from)) {
        if (isRouter(item)) {
          aggregate[key] = step(item._def.record, [...path, key])
        } else if (isProcedure(item)) {
          const fullPath = [...path, key].join('.')
          if (procedures[fullPath]) throw new Error(`Duplicate key: ${fullPath}`)
          procedures[fullPath] = item
          aggregate[key] = item
        } else {
          aggregate[key] = step(item, [...path, key])
        }
      }
      return aggregate
    }
    const record = step(input, [])

    const _def: RouterDef<TRoot, any> = { _config: config, router: true, procedures, record }
    const router = { ...record, _def } as unknown as BuiltRouter<TRoot, DecorateCreateRouterOptions<TInput>>
    router.createCaller = createCallerFactory<TRoot>()(router)
    return router
  }
}

type UnionToIntersection<U> = (U extends unknown ? (arg: U) => void : never) extends (arg: infer I) => void ? I : never

/** Joins routers side by side: `mergeRouters(userRouter, postRouter)`. */
export function mergeRouters<TRouters extends AnyRouter[]>(
  ...routers: TRouters
): BuiltRouter<TRouters[0]['_def']['_config']['$types'], UnionToIntersection<TRouters[number]['_def']['record']> & RouterRecord> {
  const config = routers[0]?._def._config
  if (!config) throw new Error('mergeRouters needs at least one router')
  for (const router of routers) {
    if (router._def._config.transformer !== config.transformer) throw new Error('You seem to have several transformers')
    if (router._def._config.errorFormatter !== config.errorFormatter) throw new Error('You seem to have several error formatters')
  }
  const seen = new Set<string>()
  for (const path of routers.flatMap((router) => Object.keys(router._def.procedures))) {
    if (seen.has(path)) throw new Error(`Duplicate key: ${path}`)
    seen.add(path)
  }
  return createRouterFactory(config)(Object.assign({}, ...routers.map((router) => router._def.record))) as any
}

export function getProcedureAtPath(router: AnyRouter, path: string): AnyProcedure | null {
  return router._def.procedures[path] ?? null
}

// ── Server-side calls ────────────────────────────────────────────────────────

/** The caller's shape: the record, with each procedure turned into `(input) => Promise<output>`. */
export type DecorateRouterRecord<TRecord extends RouterRecord> = {
  [K in keyof TRecord]: TRecord[K] extends AnyProcedure
    ? (input: inferProcedureInput<TRecord[K]>) => Promise<inferProcedureOutput<TRecord[K]>>
    : TRecord[K] extends RouterRecord
      ? DecorateRouterRecord<TRecord[K]>
      : never
}

export interface ErrorHandlerOptions<TContext> {
  error: TRPCError
  type: ProcedureType | 'unknown'
  path: string | undefined
  input: unknown
  ctx: TContext | undefined
}

export type RouterCaller<TRoot extends AnyRootTypes, TRecord extends RouterRecord> = (
  ctx: TRoot['ctx'] | (() => MaybePromise<TRoot['ctx']>),
  opts?: { onError?: (opts: ErrorHandlerOptions<TRoot['ctx']>) => void; signal?: AbortSignal },
) => DecorateRouterRecord<TRecord>

/**
 * Calls procedures in-process, without HTTP: `createCaller(ctx).post.byId(1)`.
 * The same middlewares and validators run, with the input passed as is (no
 * transformer, no JSON). Useful in tests and for server-side rendering.
 */
export function createCallerFactory<TRoot extends AnyRootTypes>() {
  return function createCallerInner<TRecord extends RouterRecord>(router: Router<TRoot, TRecord>): RouterCaller<TRoot, TRecord> {
    return (ctxOrFactory, opts) =>
      createRecursiveProxy(async ({ path, args }) => {
        const fullPath = path.join('.')
        const procedure = router._def.procedures[fullPath]
        if (!procedure) throw new TRPCError({ code: 'NOT_FOUND', message: `No procedure found on path "${fullPath}"` })
        let ctx: TRoot['ctx'] | undefined
        try {
          ctx = typeof ctxOrFactory === 'function' ? await (ctxOrFactory as () => MaybePromise<TRoot['ctx']>)() : ctxOrFactory
          return await procedure({ path: fullPath, type: procedure._def.type, ctx, getRawInput: async () => args[0], signal: opts?.signal })
        } catch (cause) {
          const error = getTRPCErrorFromUnknown(cause)
          opts?.onError?.({ ctx, error, input: args[0], path: fullPath, type: procedure._def.type })
          throw error
        }
      })
  }
}
