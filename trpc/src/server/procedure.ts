/**
 * A procedure is a plain async function with a `_def` attached.
 *
 *   procedure({ ctx, path, type, getRawInput, signal }) ──► middlewares ──► resolver ──► output
 *
 * Its types live in `_def.$types`, a property that is `null` at runtime.
 * Nothing reads it; it exists so that `typeof appRouter` carries every
 * procedure's input and output to the client. This "phantom" property is
 * the trick the whole library rests on.
 */
import type { Parser } from './parser.ts'
import type { AnyMiddlewareFunction, GetRawInputFn } from './middleware.ts'

export type ProcedureType = 'query' | 'mutation' | 'subscription'

export interface ProcedureTypes {
  input: unknown
  output: unknown
  meta: unknown
}

export interface ProcedureBuilderDef {
  procedure: true
  inputs: Parser[]
  output?: Parser | undefined
  meta?: Record<string, unknown> | undefined
  /** Validators, user middlewares and, last, the resolver: one chain. */
  middlewares: AnyMiddlewareFunction[]
}

export interface ProcedureDef<TType extends ProcedureType, TTypes extends ProcedureTypes> extends ProcedureBuilderDef {
  type: TType
  $types: TTypes
}

/** What a caller (the HTTP handler, `createCaller`) passes to a procedure. */
export interface ProcedureCallOptions<TContext> {
  ctx: TContext
  path: string
  type: ProcedureType
  /** Reads the input as sent. Lazy: a call rejected by a middleware never parses the body. */
  getRawInput: GetRawInputFn
  input?: unknown
  signal: AbortSignal | undefined
}

export interface Procedure<TType extends ProcedureType, TTypes extends ProcedureTypes> {
  _def: ProcedureDef<TType, TTypes>
  (opts: ProcedureCallOptions<unknown>): Promise<unknown>
}

export type QueryProcedure<TTypes extends ProcedureTypes> = Procedure<'query', TTypes>
export type MutationProcedure<TTypes extends ProcedureTypes> = Procedure<'mutation', TTypes>
export type SubscriptionProcedure<TTypes extends ProcedureTypes> = Procedure<'subscription', TTypes>

export type AnyProcedure = Procedure<ProcedureType, any>

export type inferProcedureInput<TProcedure extends AnyProcedure> = TProcedure['_def']['$types']['input']
export type inferProcedureOutput<TProcedure extends AnyProcedure> = TProcedure['_def']['$types']['output']
