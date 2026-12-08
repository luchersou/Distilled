/**
 * `initTRPC`: the one place an app fixes its context, meta, transformer
 * and error shape.
 *
 *   const t = initTRPC.context<{ user?: User }>().meta<{ auth: boolean }>().create({ transformer })
 *   t.procedure   t.router   t.middleware   t.mergeRouters   t.createCallerFactory
 *
 * `.context<T>()` and `.meta<T>()` exist only for their type parameter; at
 * runtime they return a fresh builder. `create()` builds the root config,
 * and every router and procedure made from `t` carries it, in its value and
 * its type. That is how the client later learns, from `typeof appRouter`
 * alone, whether there is a transformer and what errors look like.
 */
import { defaultFormatter, type DefaultErrorShape, type ErrorFormatter } from './error.ts'
import { createMiddlewareFactory } from './middleware.ts'
import { createBuilder } from './procedure-builder.ts'
import { createCallerFactory, createRouterFactory, mergeRouters, type RootConfig, type SSEConfig } from './router.ts'
import type { TRPCErrorShape } from './rpc.ts'
import { getDataTransformer, type DataTransformerOptions } from './transformer.ts'

export interface RuntimeConfigOptions<TContext, TShape extends TRPCErrorShape = TRPCErrorShape> {
  transformer?: DataTransformerOptions
  /** Shapes every error the server sends. What it returns is the client's error type. */
  errorFormatter?: ErrorFormatter<TContext, TShape>
  /** Adds stack traces to errors. Defaults to `NODE_ENV === 'development'`. */
  isDev?: boolean
  sse?: SSEConfig
}

type ContextCallback = (...args: any[]) => object | Promise<object>
type inferErrorShape<TFormatter> = TFormatter extends ErrorFormatter<any, infer $Shape> ? $Shape : DefaultErrorShape

class TRPCBuilder<TContext extends object, TMeta extends object> {
  /** The context type, or the `createContext` function to infer it from. */
  context<TNewContext extends object | ContextCallback>() {
    return new TRPCBuilder<TNewContext extends ContextCallback ? Awaited<ReturnType<TNewContext>> : TNewContext, TMeta>()
  }

  meta<TNewMeta extends object>() {
    return new TRPCBuilder<TContext, TNewMeta>()
  }

  create<TOptions extends RuntimeConfigOptions<TContext, TRPCErrorShape>>(opts?: TOptions) {
    type $Root = {
      ctx: TContext
      meta: TMeta
      errorShape: inferErrorShape<TOptions['errorFormatter']>
      transformer: undefined extends TOptions['transformer'] ? false : true
    }
    const config: RootConfig<$Root> = {
      $types: null as any,
      transformer: getDataTransformer(opts?.transformer),
      errorFormatter: (opts?.errorFormatter ?? defaultFormatter) as RootConfig<$Root>['errorFormatter'],
      isDev: opts?.isDev ?? globalThis.process?.env?.['NODE_ENV'] === 'development',
      sse: opts?.sse,
    }
    return {
      _config: config,
      procedure: createBuilder<TContext, TMeta>(),
      middleware: createMiddlewareFactory<TContext, TMeta>(),
      router: createRouterFactory(config),
      mergeRouters,
      createCallerFactory: createCallerFactory<$Root>(),
    }
  }
}

export const initTRPC = new TRPCBuilder<object, object>()
