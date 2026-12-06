/**
 * One consumer's handle on mutations — in React, one `useMutation` call.
 *
 * It follows the *latest* mutation it started and exposes its state as a
 * result (`isPending`, `data`, `error`...). Calling `mutate` again starts a
 * new Mutation and the observer switches to it.
 */
import { getDefaultMutationState, type Mutation, type MutationObserverLike, type MutationOptions, type MutationState } from './mutation.ts'
import { notifyManager } from './notify-manager.ts'
import type { QueryClient } from './query-client.ts'
import { Subscribable } from './subscribable.ts'

/** Callbacks for a single `mutate()` call, on top of the observer's options. */
export interface MutateOptions<TData, TError, TVariables, TContext> {
  onSuccess?: (data: TData, variables: TVariables, context: TContext | undefined) => void
  onError?: (error: TError, variables: TVariables, context: TContext | undefined) => void
  onSettled?: (data: TData | undefined, error: TError | null, variables: TVariables, context: TContext | undefined) => void
}

export interface MutationObserverResult<TData = unknown, TError = Error, TVariables = void, TContext = unknown>
  extends MutationState<TData, TError, TVariables, TContext> {
  isIdle: boolean
  isPending: boolean
  isSuccess: boolean
  isError: boolean
  mutate: (variables: TVariables, options?: MutateOptions<TData, TError, TVariables, TContext>) => Promise<TData>
  reset: () => void
}

export class MutationObserver<TData = unknown, TError = Error, TVariables = void, TContext = unknown>
  extends Subscribable<(result: MutationObserverResult<TData, TError, TVariables, TContext>) => void>
  implements MutationObserverLike
{
  options!: MutationOptions<TData, TError, TVariables, TContext>
  readonly #client: QueryClient
  #currentMutation: Mutation<TData, TError, TVariables, TContext> | undefined
  #currentResult!: MutationObserverResult<TData, TError, TVariables, TContext>
  #mutateOptions: MutateOptions<TData, TError, TVariables, TContext> | undefined

  constructor(client: QueryClient, options: MutationOptions<TData, TError, TVariables, TContext>) {
    super()
    this.#client = client
    this.setOptions(options)
    this.#updateResult()
  }

  setOptions(options: MutationOptions<TData, TError, TVariables, TContext>): void {
    this.options = this.#client.defaultMutationOptions(options)
    this.#currentMutation?.setOptions(this.options)
  }

  protected override onUnsubscribe(): void {
    if (!this.hasListeners()) this.#currentMutation?.removeObserver(this)
  }

  getCurrentResult(): MutationObserverResult<TData, TError, TVariables, TContext> {
    return this.#currentResult
  }

  mutate = (
    variables: TVariables,
    options?: MutateOptions<TData, TError, TVariables, TContext>,
  ): Promise<TData> => {
    this.#mutateOptions = options
    this.#currentMutation?.removeObserver(this)
    this.#currentMutation = this.#client.getMutationCache().build(this.options)
    this.#currentMutation.addObserver(this)
    return this.#currentMutation.execute(variables)
  }

  /** Back to idle: forget the last mutation (it keeps running, we just stop following it). */
  reset = (): void => {
    this.#currentMutation?.removeObserver(this)
    this.#currentMutation = undefined
    this.#mutateOptions = undefined
    this.#updateResult()
    this.#notify()
  }

  onMutationUpdate(action: { type: string }): void {
    this.#updateResult()
    this.#notify(action)
  }

  #updateResult(): void {
    const state = this.#currentMutation?.state ?? getDefaultMutationState<TData, TError, TVariables, TContext>()
    this.#currentResult = {
      ...state,
      isIdle: state.status === 'idle',
      isPending: state.status === 'pending',
      isSuccess: state.status === 'success',
      isError: state.status === 'error',
      mutate: this.mutate,
      reset: this.reset,
    }
  }

  #notify(action?: { type: string }): void {
    notifyManager.batch(() => {
      // Per-call callbacks only fire while someone is listening: if the
      // component that called `mutate` has unmounted, its callbacks (which
      // typically set local state or navigate) must not run.
      if (this.#mutateOptions && this.hasListeners() && action) {
        const { data, error, variables, context } = this.#currentResult
        const variablesOf = variables as TVariables
        if (action.type === 'success') {
          this.#mutateOptions.onSuccess?.(data as TData, variablesOf, context)
          this.#mutateOptions.onSettled?.(data, null, variablesOf, context)
        } else if (action.type === 'error') {
          this.#mutateOptions.onError?.(error as TError, variablesOf, context)
          this.#mutateOptions.onSettled?.(undefined, error, variablesOf, context)
        }
      }
      this.listeners.forEach((listener) => listener(this.#currentResult))
    })
  }
}
