/**
 * Mutations: requests that *change* server data (create, update, delete).
 *
 * Unlike queries, mutations are not shared or deduplicated: every
 * `mutate()` call is its own Mutation. What they do share with queries is
 * the Retryer (so they pause while offline) and a lifecycle of callbacks:
 *
 *   onMutate → mutationFn → onSuccess | onError → onSettled
 *
 * `onMutate` runs before the request, and whatever it returns comes back as
 * `context` in the other callbacks. That is the recipe for optimistic
 * updates: write the expected result into the cache in `onMutate`, return
 * the previous value, and put it back in `onError` if the server refused.
 */
import { notifyManager } from './notify-manager.ts'
import { onlineManager } from './online-manager.ts'
import { Removable } from './removable.ts'
import { Retryer } from './retryer.ts'
import { Subscribable } from './subscribable.ts'
import type { QueryKey, RetryDelayValue, RetryValue } from './types.ts'
import { noop } from './utils.ts'

export type MutationStatus = 'idle' | 'pending' | 'success' | 'error'

export interface MutationOptions<TData = unknown, TError = Error, TVariables = void, TContext = unknown> {
  mutationFn?: (variables: TVariables) => Promise<TData>
  mutationKey?: QueryKey
  /** Default 0: a failed write is not retried unless asked (it may not be safe to repeat). */
  retry?: RetryValue<TError>
  retryDelay?: RetryDelayValue<TError>
  gcTime?: number
  onMutate?: (variables: TVariables) => TContext | Promise<TContext>
  onSuccess?: (data: TData, variables: TVariables, context: TContext | undefined) => unknown
  onError?: (error: TError, variables: TVariables, context: TContext | undefined) => unknown
  onSettled?: (
    data: TData | undefined,
    error: TError | null,
    variables: TVariables,
    context: TContext | undefined,
  ) => unknown
}

export interface MutationState<TData = unknown, TError = Error, TVariables = void, TContext = unknown> {
  context: TContext | undefined
  data: TData | undefined
  error: TError | null
  failureCount: number
  failureReason: TError | null
  isPaused: boolean
  status: MutationStatus
  variables: TVariables | undefined
  submittedAt: number
}

type MutationAction<TData, TError, TVariables, TContext> =
  | { type: 'pending'; variables: TVariables; context?: TContext }
  | { type: 'failed'; failureCount: number; error: TError }
  | { type: 'pause' }
  | { type: 'continue' }
  | { type: 'success'; data: TData }
  | { type: 'error'; error: TError }

/** What a Mutation needs from its observers (the MutationObserver implements this). */
export interface MutationObserverLike {
  onMutationUpdate(action: { type: string }): void
}

export function getDefaultMutationState<TData, TError, TVariables, TContext>(): MutationState<
  TData,
  TError,
  TVariables,
  TContext
> {
  return {
    context: undefined,
    data: undefined,
    error: null,
    failureCount: 0,
    failureReason: null,
    isPaused: false,
    status: 'idle',
    variables: undefined,
    submittedAt: 0,
  }
}

export class Mutation<TData = unknown, TError = Error, TVariables = void, TContext = unknown> extends Removable {
  readonly mutationId: number
  options: MutationOptions<TData, TError, TVariables, TContext>
  state: MutationState<TData, TError, TVariables, TContext> = getDefaultMutationState()
  readonly #cache: MutationCache
  #observers: MutationObserverLike[] = []
  #retryer: Retryer<TData, TError> | undefined

  constructor(cache: MutationCache, mutationId: number, options: MutationOptions<TData, TError, TVariables, TContext>) {
    super()
    this.#cache = cache
    this.mutationId = mutationId
    this.options = options
    this.updateGcTime(options.gcTime)
    this.scheduleGc()
  }

  setOptions(options: MutationOptions<TData, TError, TVariables, TContext>): void {
    this.options = options
    this.updateGcTime(options.gcTime)
  }

  addObserver(observer: MutationObserverLike): void {
    if (this.#observers.includes(observer)) return
    this.#observers.push(observer)
    this.clearGcTimeout()
  }

  removeObserver(observer: MutationObserverLike): void {
    this.#observers = this.#observers.filter((o) => o !== observer)
    this.scheduleGc()
  }

  protected optionalRemove(): void {
    if (this.#observers.length > 0) return
    // A running mutation must finish (its callbacks may update the cache).
    if (this.state.status === 'pending') this.scheduleGc()
    else this.#cache.remove(this)
  }

  /** Resumes a mutation that was paused while offline. */
  continue(): Promise<unknown> {
    return this.#retryer?.continue() ?? Promise.resolve()
  }

  async execute(variables: TVariables): Promise<TData> {
    const { options } = this
    this.#dispatch({ type: 'pending', variables })

    try {
      const context = await options.onMutate?.(variables)
      if (context !== undefined) this.#dispatch({ type: 'pending', variables, context })

      this.#retryer = new Retryer<TData, TError>({
        fn: () => (options.mutationFn ? options.mutationFn(variables) : Promise.reject(new Error('No mutationFn'))),
        onFail: (failureCount, error) => this.#dispatch({ type: 'failed', failureCount, error }),
        onPause: () => this.#dispatch({ type: 'pause' }),
        onContinue: () => this.#dispatch({ type: 'continue' }),
        retry: options.retry ?? 0,
        retryDelay: options.retryDelay,
        canRun: () => onlineManager.isOnline(),
      })
      const data = await this.#retryer.promise

      // The callbacks run *before* the state flips to success, so a
      // returned promise (typically `invalidateQueries`) is awaited while
      // the UI still shows `isPending`.
      await options.onSuccess?.(data, variables, this.state.context)
      await options.onSettled?.(data, null, variables, this.state.context)
      this.#dispatch({ type: 'success', data })
      return data
    } catch (caught) {
      const error = caught as TError
      try {
        await options.onError?.(error, variables, this.state.context)
        await options.onSettled?.(undefined, error, variables, this.state.context)
      } finally {
        this.#dispatch({ type: 'error', error })
      }
      throw error
    }
  }

  #dispatch(action: MutationAction<TData, TError, TVariables, TContext>): void {
    this.state = mutationReducer(this.state, action)
    notifyManager.batch(() => {
      this.#observers.forEach((observer) => observer.onMutationUpdate(action))
      this.#cache.notify({ type: 'updated', mutation: this })
    })
  }
}

function mutationReducer<TData, TError, TVariables, TContext>(
  state: MutationState<TData, TError, TVariables, TContext>,
  action: MutationAction<TData, TError, TVariables, TContext>,
): MutationState<TData, TError, TVariables, TContext> {
  switch (action.type) {
    case 'pending':
      return {
        ...getDefaultMutationState(),
        context: action.context,
        variables: action.variables,
        status: 'pending',
        isPaused: !onlineManager.isOnline(),
        submittedAt: Date.now(),
      }
    case 'failed':
      return { ...state, failureCount: action.failureCount, failureReason: action.error }
    case 'pause':
      return { ...state, isPaused: true }
    case 'continue':
      return { ...state, isPaused: false }
    case 'success':
      return { ...state, data: action.data, error: null, failureReason: null, isPaused: false, status: 'success' }
    case 'error':
      return {
        ...state,
        data: undefined,
        error: action.error,
        failureCount: state.failureCount + 1,
        failureReason: action.error,
        isPaused: false,
        status: 'error',
      }
  }
}

export interface MutationCacheEvent {
  type: 'added' | 'removed' | 'updated'
  mutation: Mutation<any, any, any, any>
}

/** Keeps every mutation until it is garbage collected, so devtools and `isMutating` can see them. */
export class MutationCache extends Subscribable<(event: MutationCacheEvent) => void> {
  readonly #mutations = new Set<Mutation<any, any, any, any>>()
  #nextId = 0

  build<TData, TError, TVariables, TContext>(
    options: MutationOptions<TData, TError, TVariables, TContext>,
  ): Mutation<TData, TError, TVariables, TContext> {
    const mutation = new Mutation(this, ++this.#nextId, options)
    this.#mutations.add(mutation)
    this.notify({ type: 'added', mutation })
    return mutation
  }

  remove(mutation: Mutation<any, any, any, any>): void {
    if (!this.#mutations.delete(mutation)) return
    mutation.destroy()
    this.notify({ type: 'removed', mutation })
  }

  getAll(): Array<Mutation<any, any, any, any>> {
    return [...this.#mutations]
  }

  notify(event: MutationCacheEvent): void {
    notifyManager.batch(() => this.listeners.forEach((listener) => listener(event)))
  }

  resumePausedMutations(): Promise<unknown> {
    const paused = this.getAll().filter((mutation) => mutation.state.isPaused)
    return Promise.all(paused.map((mutation) => mutation.continue().catch(noop)))
  }

  clear(): void {
    notifyManager.batch(() => this.getAll().forEach((mutation) => this.remove(mutation)))
  }
}
