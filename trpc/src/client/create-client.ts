/**
 * `createTRPCClient<AppRouter>()`: the untyped client behind a recursive
 * proxy, and a mapped type that makes it look like the router.
 *
 *   type AppRouter = typeof appRouter         (server; `import type`, erased)
 *   client.post.byId.query({ id: 1 })         → untyped.query('post.byId', { id: 1 })
 *   client.post.create.mutate({ title })      → untyped.mutation('post.create', ...)
 *   client.onPost.subscribe(input, { onData }) → untyped.subscription('onPost', ...)
 *
 * The runtime is the proxy: the last property names the method, the ones
 * before it form the path. The *types* walk the router's record, turn each
 * procedure into `{ query }`, `{ mutate }` or `{ subscribe }` by its type,
 * and type the input and output from its `$types`. No code generation: when
 * the server changes, the client's types change on the next keystroke.
 */
import type { Unsubscribable } from '../server/observable.ts'
import type { inferTransformedProcedureOutput } from '../server/inference.ts'
import type { AnyProcedure, inferProcedureInput, ProcedureType } from '../server/procedure.ts'
import { createRecursiveProxy } from '../server/proxy.ts'
import type { AnyRootTypes, AnyRouter, RouterRecord } from '../server/router.ts'
import type { TRPCClientError } from './error.ts'
import {
  TRPCUntypedClient,
  type CreateTRPCClientOptions,
  type TRPCRequestOptions,
  type TRPCSubscriptionObserver,
} from './untyped-client.ts'

type DecorateProcedure<TRouter extends AnyRouter, TProcedure extends AnyProcedure> = TProcedure['_def']['type'] extends 'query'
  ? { query(input: inferProcedureInput<TProcedure>, opts?: TRPCRequestOptions): Promise<inferOutput<TRouter, TProcedure>> }
  : TProcedure['_def']['type'] extends 'mutation'
    ? { mutate(input: inferProcedureInput<TProcedure>, opts?: TRPCRequestOptions): Promise<inferOutput<TRouter, TProcedure>> }
    : {
        subscribe(
          input: inferProcedureInput<TProcedure>,
          opts: Partial<TRPCSubscriptionObserver<inferOutput<TRouter, TProcedure>, TRPCClientError<TRouter>>> & TRPCRequestOptions,
        ): Unsubscribable
      }

type inferOutput<TRouter extends AnyRouter, TProcedure extends AnyProcedure> = inferTransformedProcedureOutput<
  TRouter['_def']['_config']['$types'] & AnyRootTypes,
  TProcedure
>

type DecoratedProcedureRecord<TRouter extends AnyRouter, TRecord extends RouterRecord> = {
  [K in keyof TRecord]: TRecord[K] extends AnyProcedure
    ? DecorateProcedure<TRouter, TRecord[K]>
    : TRecord[K] extends RouterRecord
      ? DecoratedProcedureRecord<TRouter, TRecord[K]>
      : never
}

export type TRPCClient<TRouter extends AnyRouter> = DecoratedProcedureRecord<TRouter, TRouter['_def']['record']>

const clientCallTypeToProcedureType: Record<string, ProcedureType> = {
  query: 'query',
  mutate: 'mutation',
  subscribe: 'subscription',
}

export function createTRPCClient<TRouter extends AnyRouter>(opts: CreateTRPCClientOptions<TRouter>): TRPCClient<TRouter> {
  const client = new TRPCUntypedClient<TRouter>(opts)
  return createRecursiveProxy(({ path, args }) => {
    const method = path[path.length - 1] ?? ''
    const type = clientCallTypeToProcedureType[method]
    if (!type) throw new TypeError(`"${method}" is not a client method: use query, mutate or subscribe`)
    const fullPath = path.slice(0, -1).join('.')
    if (type === 'subscription') return client.subscription(fullPath, args[0], (args[1] ?? {}) as never)
    return client[type](fullPath, args[0], args[1] as TRPCRequestOptions | undefined)
  })
}
