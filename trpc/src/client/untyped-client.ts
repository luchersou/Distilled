/**
 * The client without the types: `query(path, input)`, `mutation(path,
 * input)`, `subscription(path, input, callbacks)`. Each call becomes an
 * operation sent down the link chain. Queries and mutations wait for the
 * first result; subscriptions turn the stream of results into callbacks.
 */
import { observableToPromise, type Unsubscribable } from '../server/observable.ts'
import type { ProcedureType } from '../server/procedure.ts'
import type { AnyRouter } from '../server/router.ts'
import { TRPCClientError } from './error.ts'
import {
  createChain,
  type OperationContext,
  type OperationLink,
  type OperationResultEnvelope,
  type TRPCConnectionState,
  type TRPCLink,
} from './links/types.ts'

export interface TRPCRequestOptions {
  /** Aborting it cancels the request (or ends the subscription). */
  signal?: AbortSignal
  /** Passed to the links, as `op.context`. */
  context?: OperationContext
}

export interface TRPCSubscriptionObserver<TValue, TError> {
  onStarted: () => void
  onData: (value: TValue) => void
  onError: (err: TError) => void
  onStopped: () => void
  onComplete: () => void
  onConnectionStateChange: (state: TRPCConnectionState<TError>) => void
}

export interface CreateTRPCClientOptions<TRouter extends AnyRouter> {
  links: TRPCLink<TRouter>[]
}

export class TRPCUntypedClient<TRouter extends AnyRouter> {
  readonly #links: OperationLink<TRouter>[]
  #requestId = 0

  constructor(opts: CreateTRPCClientOptions<TRouter>) {
    this.#links = opts.links.map((link) => link({}))
  }

  #request(type: ProcedureType, path: string, input: unknown, opts?: TRPCRequestOptions) {
    return createChain<TRouter>({
      links: this.#links,
      op: { id: ++this.#requestId, type, path, input, context: opts?.context ?? {}, signal: opts?.signal },
    })
  }

  async #requestAsPromise(type: ProcedureType, path: string, input: unknown, opts?: TRPCRequestOptions): Promise<unknown> {
    try {
      const envelope = (await observableToPromise(this.#request(type, path, input, opts))) as OperationResultEnvelope<unknown, unknown>
      return 'data' in envelope.result ? envelope.result.data : undefined
    } catch (err) {
      throw TRPCClientError.from(err)
    }
  }

  query(path: string, input?: unknown, opts?: TRPCRequestOptions): Promise<unknown> {
    return this.#requestAsPromise('query', path, input, opts)
  }

  mutation(path: string, input?: unknown, opts?: TRPCRequestOptions): Promise<unknown> {
    return this.#requestAsPromise('mutation', path, input, opts)
  }

  subscription(
    path: string,
    input: unknown,
    opts: Partial<TRPCSubscriptionObserver<unknown, TRPCClientError<TRouter>>> & TRPCRequestOptions,
  ): Unsubscribable {
    return this.#request('subscription', path, input, opts).subscribe({
      next(envelope) {
        const result = envelope.result
        if (!('type' in result) || result.type === 'data' || result.type === undefined) {
          opts.onData?.((result as { data: unknown }).data)
        } else if (result.type === 'started') {
          opts.onStarted?.()
        } else if (result.type === 'stopped') {
          opts.onStopped?.()
        } else if (result.type === 'state') {
          opts.onConnectionStateChange?.(result)
        }
      },
      error: (err) => opts.onError?.(err),
      complete: () => opts.onComplete?.(),
    })
  }
}
