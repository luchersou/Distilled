/**
 * From `typeof appRouter` to the types a client sees.
 *
 * The output a client receives is not always what the resolver returned:
 * without a transformer it went through JSON, so `Date` became `string`.
 * Both the client and these helpers apply that rule, so a type written with
 * `inferRouterOutputs` matches what `client.x.query()` resolves to.
 */
import type { AnyProcedure, inferProcedureInput, inferProcedureOutput } from './procedure.ts'
import type { AnyRootTypes, AnyRouter, RouterRecord } from './router.ts'
import type { inferTrackedOutput } from './sse.ts'
import type { inferAsyncIterableYield, Serialize } from './types.ts'

export type inferTransformedValue<TRoot extends AnyRootTypes, TValue> = TRoot['transformer'] extends true
  ? TValue
  : Serialize<TValue>

/** For a subscription, the type of one event as `onData` receives it. */
export type inferTransformedEvent<TRoot extends AnyRootTypes, TValue> =
  inferTrackedOutput<inferAsyncIterableYield<TValue>> extends infer $Event
    ? $Event extends { id: string; data: infer $Data }
      ? { id: string; data: inferTransformedValue<TRoot, $Data> }
      : inferTransformedValue<TRoot, $Event>
    : never

export type inferTransformedProcedureOutput<TRoot extends AnyRootTypes, TProcedure extends AnyProcedure> =
  TProcedure['_def']['type'] extends 'subscription'
    ? inferTransformedEvent<TRoot, inferProcedureOutput<TProcedure>>
    : inferTransformedValue<TRoot, inferProcedureOutput<TProcedure>>

type RecordInputs<TRecord extends RouterRecord> = {
  [K in keyof TRecord]: TRecord[K] extends AnyProcedure
    ? inferProcedureInput<TRecord[K]>
    : TRecord[K] extends RouterRecord
      ? RecordInputs<TRecord[K]>
      : never
}

type RecordOutputs<TRoot extends AnyRootTypes, TRecord extends RouterRecord> = {
  [K in keyof TRecord]: TRecord[K] extends AnyProcedure
    ? inferTransformedProcedureOutput<TRoot, TRecord[K]>
    : TRecord[K] extends RouterRecord
      ? RecordOutputs<TRoot, TRecord[K]>
      : never
}

/** `inferRouterInputs<AppRouter>['post']['create']` is what `post.create` takes. */
export type inferRouterInputs<TRouter extends AnyRouter> = RecordInputs<TRouter['_def']['record']>
export type inferRouterOutputs<TRouter extends AnyRouter> = RecordOutputs<
  TRouter['_def']['_config']['$types'],
  TRouter['_def']['record']
>
