/**
 * One consumer's view of a query — in React, one `useQuery` call.
 *
 * The Query holds raw state shared by everyone. The observer holds what
 * differs per consumer: its options (`staleTime`, `select`, `enabled`...),
 * its timers, and the *result* it derives from the raw state (`isLoading`,
 * `isStale`, selected data...). It decides when to fetch: on mount, when the
 * key changes, on window focus, on reconnect and on an interval.
 *
 * Listeners are only told when the derived result actually changed (by a
 * shallow comparison), so a component re-renders only when what it shows
 * is different.
 */
import { focusManager } from './focus-manager.ts'
import { notifyManager } from './notify-manager.ts'
import { onlineManager } from './online-manager.ts'
import type { FetchOptions, Query, QueryObserverLike } from './query.ts'
import type { QueryClient } from './query-client.ts'
import { Subscribable } from './subscribable.ts'
import type { QueryKey, QueryObserverOptions, QueryObserverResult } from './types.ts'
import { noop, replaceEqualDeep, shallowEqualObjects, timeUntilStale } from './utils.ts'

export class QueryObserver<
    TQueryFnData = unknown,
    TError = Error,
    TData = TQueryFnData,
    TQueryKey extends QueryKey = QueryKey,
  >
  extends Subscribable<(result: QueryObserverResult<TData, TError>) => void>
  implements QueryObserverLike
{
  options!: QueryObserverOptions<TQueryFnData, TError, TData, TQueryKey>
  readonly #client: QueryClient
  #currentQuery!: Query<TQueryFnData, TError, TQueryKey>
  #currentResult!: QueryObserverResult<TData, TError>
  // Memoized `select`: only re-run when the input data or the function changes.
  #selectFn: ((data: TQueryFnData) => TData) | undefined
  #selectInput: TQueryFnData | undefined
  #selectResult: TData | undefined
  #staleTimeout: ReturnType<typeof setTimeout> | undefined
  #refetchInterval: ReturnType<typeof setInterval> | undefined

  constructor(client: QueryClient, options: QueryObserverOptions<TQueryFnData, TError, TData, TQueryKey>) {
    super()
    this.#client = client
    this.setOptions(options)
  }

  /** A stable function (same reference forever), so it is safe in effect dependencies. */
  refetch = (options?: FetchOptions): Promise<QueryObserverResult<TData, TError>> =>
    this.#executeFetch({ cancelRefetch: options?.cancelRefetch ?? true }).then(() => {
      this.updateResult()
      return this.#currentResult
    })

  protected override onSubscribe(): void {
    // Only the first listener "mounts" the observer.
    if (this.listeners.size !== 1) return
    this.#currentQuery.addObserver(this)
    if (shouldFetchOnMount(this.#currentQuery, this.options)) void this.#executeFetch()
    else this.updateResult()
    this.#updateTimers()
  }

  protected override onUnsubscribe(): void {
    if (!this.hasListeners()) this.destroy()
  }

  destroy(): void {
    this.listeners.clear()
    this.#clearTimers()
    this.#currentQuery.removeObserver(this)
  }

  setOptions(options: QueryObserverOptions<TQueryFnData, TError, TData, TQueryKey>): void {
    const previousOptions = this.options
    const previousQuery = this.#currentQuery

    this.options = this.#client.defaultQueryOptions(options)
    this.#updateQuery()
    this.#currentQuery.setOptions(this.options)

    // The key changed (a new page, a new id) or the observer was just
    // enabled: fetch the new query if its data is not fresh.
    const mounted = this.hasListeners()
    const changed = this.#currentQuery !== previousQuery || previousOptions?.enabled === false
    if (mounted && changed && isStale(this.#currentQuery, this.options)) void this.#executeFetch()

    this.updateResult()
    if (mounted) this.#updateTimers()
  }

  getCurrentResult(): QueryObserverResult<TData, TError> {
    return this.#currentResult
  }

  getCurrentQuery(): Query<TQueryFnData, TError, TQueryKey> {
    return this.#currentQuery
  }

  /**
   * The result as it *will* be once mounting finishes. A component renders
   * before it subscribes; if mounting is going to start a fetch, the first
   * render should already say `isLoading`, not flash an idle state.
   */
  getOptimisticResult(
    options: QueryObserverOptions<TQueryFnData, TError, TData, TQueryKey>,
  ): QueryObserverResult<TData, TError> {
    const defaulted = this.#client.defaultQueryOptions(options)
    const query = this.#client.getQueryCache().build(defaulted)
    return this.createResult(query, defaulted, true)
  }

  /** Called by the Query on every state change. */
  onQueryUpdate(): void {
    this.updateResult()
    if (this.hasListeners()) this.#updateTimers()
  }

  shouldFetchOnWindowFocus(): boolean {
    return shouldFetchOn(this.#currentQuery, this.options, this.options.refetchOnWindowFocus ?? true)
  }

  shouldFetchOnReconnect(): boolean {
    return shouldFetchOn(this.#currentQuery, this.options, this.options.refetchOnReconnect ?? true)
  }

  protected createResult(
    query: Query<TQueryFnData, TError, TQueryKey>,
    options: QueryObserverOptions<TQueryFnData, TError, TData, TQueryKey>,
    optimistic = false,
  ): QueryObserverResult<TData, TError> {
    const { state } = query
    let { status, fetchStatus } = state

    if (optimistic) {
      const willFetch = this.hasListeners()
        ? query !== this.#currentQuery && isStale(query, options)
        : shouldFetchOnMount(query, options)
      if (willFetch) {
        fetchStatus = onlineManager.isOnline() ? 'fetching' : 'paused'
        if (state.data === undefined) status = 'pending'
      }
    }

    let data: TData | undefined
    if (state.data !== undefined) {
      if (options.select) {
        if (state.data !== this.#selectInput || options.select !== this.#selectFn) {
          const selected = options.select(state.data)
          // Selected data is new on every run; share structure with the last result.
          this.#selectResult =
            options.structuralSharing === false ? selected : replaceEqualDeep(this.#currentResult?.data, selected)
          this.#selectInput = state.data
          this.#selectFn = options.select
        }
        data = this.#selectResult
      } else {
        // Without `select`, TData is TQueryFnData.
        data = state.data as unknown as TData
      }
    }

    const isFetching = fetchStatus === 'fetching'
    const isPending = status === 'pending'
    const result = {
      data,
      error: state.error,
      status,
      fetchStatus,
      dataUpdatedAt: state.dataUpdatedAt,
      failureCount: state.failureCount,
      failureReason: state.failureReason,
      isPending,
      isSuccess: status === 'success',
      isError: status === 'error',
      isFetching,
      isPaused: fetchStatus === 'paused',
      isLoading: isPending && isFetching,
      isRefetching: isFetching && !isPending,
      isStale: isStale(query, options),
      refetch: this.refetch,
    }
    // The union's invariants (success ⇒ data defined...) hold by construction.
    return result as QueryObserverResult<TData, TError>
  }

  /** Recomputes the result and notifies listeners only if something visible changed. */
  protected updateResult(): void {
    const next = this.createResult(this.#currentQuery, this.options)
    if (shallowEqualObjects(this.#currentResult, next)) return
    this.#currentResult = next
    notifyManager.batch(() => this.listeners.forEach((listener) => listener(next)))
  }

  #updateQuery(): void {
    const query = this.#client.getQueryCache().build(this.options)
    if (query === this.#currentQuery) return
    const previousQuery = this.#currentQuery
    this.#currentQuery = query
    if (this.hasListeners()) {
      previousQuery?.removeObserver(this)
      query.addObserver(this)
    }
  }

  #executeFetch(fetchOptions?: FetchOptions): Promise<unknown> {
    this.#updateQuery()
    // Errors live in the result (`isError`); the promise must not reject unhandled.
    return this.#currentQuery.fetch(this.options, fetchOptions).catch(noop)
  }

  #updateTimers(): void {
    this.#clearTimers()

    // Data goes from fresh to stale with no event; a timer flips `isStale`.
    const { staleTime = 0, refetchInterval, enabled } = this.options
    if (!this.#currentResult.isStale && Number.isFinite(staleTime)) {
      const time = timeUntilStale(this.#currentResult.dataUpdatedAt, staleTime)
      this.#staleTimeout = setTimeout(() => this.updateResult(), time + 1)
    }

    // Polling pauses while the window is hidden: nobody is looking.
    if (enabled !== false && refetchInterval) {
      this.#refetchInterval = setInterval(() => {
        if (focusManager.isFocused()) void this.#executeFetch()
      }, refetchInterval)
    }
  }

  #clearTimers(): void {
    clearTimeout(this.#staleTimeout)
    clearInterval(this.#refetchInterval)
  }
}

function isStale(query: Query<any, any, any>, options: QueryObserverOptions<any, any, any, any>): boolean {
  return options.enabled !== false && query.isStaleByTime(options.staleTime)
}

/** On mount: fetch if there is no data yet, or if the data is stale (per `refetchOnMount`). */
function shouldFetchOnMount(query: Query<any, any, any>, options: QueryObserverOptions<any, any, any, any>): boolean {
  if (options.enabled === false) return false
  return query.state.data === undefined || shouldFetchOn(query, options, options.refetchOnMount ?? true)
}

/** `'always'` refetches even fresh data; `true` only stale data; `false` never. */
function shouldFetchOn(
  query: Query<any, any, any>,
  options: QueryObserverOptions<any, any, any, any>,
  setting: boolean | 'always',
): boolean {
  if (options.enabled === false || setting === false) return false
  return setting === 'always' || isStale(query, options)
}
