/**
 * Links: the client's middleware chain.
 *
 *   client.post.byId.query(1)
 *        │  operation { id, type: 'query', path: 'post.byId', input: 1, context, signal }
 *        ▼
 *   loggerLink ──next(op)──► splitLink ──► httpBatchLink ──► fetch
 *        ◄──── observable of results ◄───────────┘
 *
 * Each link gets the operation and `next`, and returns an observable of
 * results. A link can change the operation, observe the results (logging),
 * route to other chains (`splitLink`), retry, or end the chain by doing I/O
 * (a "terminating" link: `httpLink`, `httpBatchLink`, `httpSubscriptionLink`).
 * Exactly one terminating link must end each path.
 *
 * Links are set up in two steps: `link(runtime)` once per client (where a
 * batching link creates its queues), then `operationLink({ op, next })` per call.
 */
import { observable, type Observable } from '../../server/observable.ts'
import type { ProcedureType } from '../../server/procedure.ts'
import type { AnyRouter } from '../../server/router.ts'
import type { TRPCClientError } from '../error.ts'

export type OperationContext = Record<string, unknown>

export interface Operation<TInput = unknown> {
  id: number
  type: ProcedureType
  path: string
  input: TInput
  /** Free-form data for links, such as `{ skipBatch: true }` for a splitLink to read. */
  context: OperationContext
  signal: AbortSignal | undefined
}

/** A subscription's lifecycle, reported alongside its data. */
export type TRPCConnectionState<TError> =
  | { type: 'state'; state: 'idle'; error: null }
  | { type: 'state'; state: 'connecting'; error: TError | null }
  | { type: 'state'; state: 'pending'; error: null }

export type OperationResult<TOutput, TError> =
  | { type?: 'data'; data: TOutput; id?: string }
  | { type: 'started' }
  | { type: 'stopped' }
  | TRPCConnectionState<TError>

export interface OperationResultEnvelope<TOutput, TError> {
  result: OperationResult<TOutput, TError>
  context?: OperationContext
}

export type OperationResultObservable<TRouter extends AnyRouter, TOutput> = Observable<
  OperationResultEnvelope<TOutput, TRPCClientError<TRouter>>,
  TRPCClientError<TRouter>
>

export type OperationLink<TRouter extends AnyRouter, TInput = unknown, TOutput = unknown> = (opts: {
  op: Operation<TInput>
  next: (op: Operation<TInput>) => OperationResultObservable<TRouter, TOutput>
}) => OperationResultObservable<TRouter, TOutput>

/** Per-client setup. The original passes nothing useful here anymore either. */
export interface TRPCClientRuntime {}

export type TRPCLink<TRouter extends AnyRouter> = (runtime: TRPCClientRuntime) => OperationLink<TRouter>

/** Runs an operation through links `[0..n]`, each one's `next` calling the one after. */
export function createChain<TRouter extends AnyRouter, TInput = unknown, TOutput = unknown>(opts: {
  links: OperationLink<TRouter, TInput, TOutput>[]
  op: Operation<TInput>
}): OperationResultObservable<TRouter, TOutput> {
  return observable((observer) => {
    function execute(index: number, op: Operation<TInput>): OperationResultObservable<TRouter, TOutput> {
      const link = opts.links[index]
      if (!link) throw new Error('No more links to execute - did you forget to add an ending link?')
      return link({ op, next: (nextOp) => execute(index + 1, nextOp) })
    }
    return execute(0, opts.op).subscribe(observer)
  })
}
