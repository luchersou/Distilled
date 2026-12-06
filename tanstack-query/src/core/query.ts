/**
 * One cache entry: the state of one query key, shared by every component
 * that uses it.
 *
 * This sharing is the heart of the library. Ten components asking for
 * `['todos']` do not make ten requests: they all observe the same Query, and
 * while a fetch is running, any further fetch returns the same promise
 * (deduplication). When the data arrives, all of them update together.
 *
 * State changes go through a reducer (`dispatch(action)`), so every
 * transition is explicit and every change notifies observers and the cache
 * in one place.
 */
import { onlineManager } from './online-manager.ts'
import { notifyManager } from './notify-manager.ts'
import type { QueryCache } from './query-cache.ts'
import { Removable } from './removable.ts'
import { CancelledError, Retryer, type CancelOptions } from './retryer.ts'
import type { QueryFunctionContext, QueryKey, QueryOptions, QueryState } from './types.ts'
import { noop, replaceEqualDeep, timeUntilStale } from './utils.ts'

/** What a Query needs from the observers watching it (the QueryObserver implements this). */
export interface QueryObserverLike {
  readonly options: { enabled?: boolean; staleTime?: number }
  onQueryUpdate(): void
  shouldFetchOnWindowFocus(): boolean
  shouldFetchOnReconnect(): boolean
  refetch(options?: { cancelRefetch?: boolean }): Promise<unknown>
}

export interface FetchOptions {
  /** If a fetch is already running: cancel it and start over (true), or join it (false). */
  cancelRefetch?: boolean
}

export type QueryAction<TData, TError> =
  | { type: 'fetch' }
  | { type: 'failed'; failureCount: number; error: TError }
  | { type: 'pause' }
  | { type: 'continue' }
  | { type: 'success'; data: TData; dataUpdatedAt?: number; manual?: boolean }
  | { type: 'error'; error: TError }
  | { type: 'invalidate' }
  | { type: 'setState'; state: Partial<QueryState<TData, TError>> }

interface QueryConfig<TQueryFnData, TError, TQueryKey extends QueryKey> {
  cache: QueryCache
  queryKey: TQueryKey
  queryHash: string
  options: QueryOptions<TQueryFnData, TError, TQueryKey>
  state?: QueryState<TQueryFnData, TError>
}

export class Query<TQueryFnData = unknown, TError = Error, TQueryKey extends QueryKey = QueryKey> extends Removable {
  readonly queryKey: TQueryKey
  readonly queryHash: string
  options!: QueryOptions<TQueryFnData, TError, TQueryKey>
  state: QueryState<TQueryFnData, TError>
  readonly #initialState: QueryState<TQueryFnData, TError>
  #revertState: QueryState<TQueryFnData, TError> | undefined
  readonly #cache: QueryCache
  #retryer: Retryer<TQueryFnData, TError> | undefined
  #observers: QueryObserverLike[] = []
  #abortSignalConsumed = false

  constructor(config: QueryConfig<TQueryFnData, TError, TQueryKey>) {
    super()
    this.#cache = config.cache
    this.queryKey = config.queryKey
    this.queryHash = config.queryHash
    this.setOptions(config.options)
    this.#initialState = getDefaultState(this.options)
    this.state = config.state ?? this.#initialState
    // A query nobody observes (e.g. created by prefetchQuery) must also be collected.
    this.scheduleGc()
  }

  setOptions(options: QueryOptions<TQueryFnData, TError, TQueryKey>): void {
    this.options = { ...this.options, ...options }
    this.updateGcTime(this.options.gcTime)
  }

  protected optionalRemove(): void {
    if (this.#observers.length === 0 && this.state.fetchStatus === 'idle') {
      this.#cache.remove(this)
    }
  }

  /** Writes data, reusing unchanged parts of the previous data (structural sharing). */
  setData(newData: TQueryFnData, options?: { updatedAt?: number; manual?: boolean }): TQueryFnData {
    const data =
      this.options.structuralSharing === false ? newData : replaceEqualDeep(this.state.data, newData)
    this.#dispatch({ type: 'success', data, dataUpdatedAt: options?.updatedAt, manual: options?.manual })
    return data
  }

  setState(state: Partial<QueryState<TQueryFnData, TError>>): void {
    this.#dispatch({ type: 'setState', state })
  }

  /** Cancels the running fetch. Resolves once the cancellation has been handled. */
  cancel(options?: CancelOptions): Promise<void> {
    const promise = this.#retryer?.promise
    this.#retryer?.cancel(options)
    return promise ? promise.then(noop).catch(noop) : Promise.resolve()
  }

  override destroy(): void {
    super.destroy()
    void this.cancel({ silent: true })
  }

  /** Has at least one observer that is allowed to fetch. */
  isActive(): boolean {
    return this.#observers.some((observer) => observer.options.enabled !== false)
  }

  /** Observed only by disabled observers, or never fetched and not observed at all. */
  isDisabled(): boolean {
    if (this.#observers.length > 0) return !this.isActive()
    return this.state.dataUpdatedAt === 0 && this.state.errorUpdatedAt === 0
  }

  /** Stale for *some* observer (each one may have its own staleTime). */
  isStale(): boolean {
    if (this.#observers.length > 0) {
      return this.#observers.some((observer) => this.isStaleByTime(observer.options.staleTime))
    }
    return this.state.data === undefined || this.state.isInvalidated
  }

  isStaleByTime(staleTime = 0): boolean {
    return (
      this.state.isInvalidated ||
      this.state.data === undefined ||
      timeUntilStale(this.state.dataUpdatedAt, staleTime) === 0
    )
  }

  getObserversCount(): number {
    return this.#observers.length
  }

  /** The window regained focus: let the first observer that wants it refetch. */
  onFocus(): void {
    this.#observers.find((observer) => observer.shouldFetchOnWindowFocus())?.refetch({ cancelRefetch: false })
    void this.#retryer?.continue()
  }

  /** The device came back online: refetch, and resume a paused fetch. */
  onOnline(): void {
    this.#observers.find((observer) => observer.shouldFetchOnReconnect())?.refetch({ cancelRefetch: false })
    void this.#retryer?.continue()
  }

  addObserver(observer: QueryObserverLike): void {
    if (this.#observers.includes(observer)) return
    this.#observers.push(observer)
    this.clearGcTimeout()
    this.#cache.notify({ type: 'observerAdded', query: this })
  }

  removeObserver(observer: QueryObserverLike): void {
    if (!this.#observers.includes(observer)) return
    this.#observers = this.#observers.filter((o) => o !== observer)

    if (this.#observers.length === 0) {
      if (this.#retryer) {
        // Nobody is waiting for the result anymore. If the query function
        // read the AbortSignal, it can really stop the request: cancel and
        // restore the old state. Otherwise the request will complete anyway,
        // so let it finish (and fill the cache), just without more retries.
        if (this.#abortSignalConsumed) this.#retryer.cancel({ revert: true })
        else this.#retryer.cancelRetry()
      }
      this.scheduleGc()
    }
    this.#cache.notify({ type: 'observerRemoved', query: this })
  }

  invalidate(): void {
    if (!this.state.isInvalidated) this.#dispatch({ type: 'invalidate' })
  }

  fetch(options?: QueryOptions<TQueryFnData, TError, TQueryKey>, fetchOptions?: FetchOptions): Promise<TQueryFnData> {
    if (this.state.fetchStatus !== 'idle' && this.#retryer) {
      if (this.state.data !== undefined && fetchOptions?.cancelRefetch) {
        // Explicit refetch while one is running: drop the old one silently.
        void this.cancel({ silent: true })
      } else {
        // Deduplication: join the request that is already in flight.
        this.#retryer.continueRetry()
        return this.#retryer.promise
      }
    }

    if (options) this.setOptions(options)
    const { queryFn } = this.options
    if (!queryFn) return Promise.reject(new Error(`Missing queryFn: '${this.queryHash}'`))

    const abortController = new AbortController()
    const markSignalConsumed = (): void => {
      this.#abortSignalConsumed = true
    }
    // A getter, so we know whether the query function actually uses the signal.
    const context: QueryFunctionContext<TQueryKey> = {
      queryKey: this.queryKey,
      get signal() {
        markSignalConsumed()
        return abortController.signal
      },
    }

    this.#abortSignalConsumed = false
    this.#revertState = this.state
    this.#dispatch({ type: 'fetch' })

    const retryer = new Retryer<TQueryFnData, TError>({
      fn: () => queryFn(context),
      abort: () => abortController.abort(),
      onFail: (failureCount, error) => this.#dispatch({ type: 'failed', failureCount, error }),
      onPause: () => this.#dispatch({ type: 'pause' }),
      onContinue: () => this.#dispatch({ type: 'continue' }),
      retry: this.options.retry,
      retryDelay: this.options.retryDelay,
      canRun: () => onlineManager.isOnline(),
    })
    this.#retryer = retryer

    return retryer.promise.then(
      (data) => this.setData(data),
      (error: unknown): TQueryFnData | Promise<TQueryFnData> => {
        if (error instanceof CancelledError) {
          // Replaced by a newer fetch: callers get that fetch's result instead.
          if (error.silent && this.#retryer !== retryer && this.#retryer) return this.#retryer.promise
          // Cancelled on purpose: go back to how things were, not to an error state.
          if (error.revert) {
            this.setState({ ...this.#revertState, fetchStatus: 'idle' })
            if (this.state.data !== undefined) return this.state.data
            throw error
          }
          if (error.silent) throw error
        }
        this.#dispatch({ type: 'error', error: error as TError })
        throw error
      },
    )
  }

  #dispatch(action: QueryAction<TQueryFnData, TError>): void {
    this.state = reducer(this.state, action)
    notifyManager.batch(() => {
      this.#observers.forEach((observer) => observer.onQueryUpdate())
      this.#cache.notify({ type: 'updated', query: this })
    })
  }
}

/**
 * Every state transition of a query. `status` (is there data?) and
 * `fetchStatus` (is a request running?) move independently: a query can be
 * `success` + `fetching` (showing data while refreshing it in the background).
 */
function reducer<TData, TError>(
  state: QueryState<TData, TError>,
  action: QueryAction<TData, TError>,
): QueryState<TData, TError> {
  switch (action.type) {
    case 'fetch':
      return {
        ...state,
        fetchStatus: onlineManager.isOnline() ? 'fetching' : 'paused',
        failureCount: 0,
        failureReason: null,
        // Keep showing existing data (or the old error) until the new result arrives.
        ...(state.data === undefined && { status: 'pending', error: null }),
      }
    case 'failed':
      return { ...state, failureCount: action.failureCount, failureReason: action.error }
    case 'pause':
      return { ...state, fetchStatus: 'paused' }
    case 'continue':
      return { ...state, fetchStatus: 'fetching' }
    case 'success':
      return {
        ...state,
        data: action.data,
        dataUpdatedAt: action.dataUpdatedAt ?? Date.now(),
        error: null,
        isInvalidated: false,
        status: 'success',
        // setQueryData ("manual") must not end a fetch that is still running.
        ...(!action.manual && { fetchStatus: 'idle', failureCount: 0, failureReason: null }),
      }
    case 'error':
      return {
        ...state,
        error: action.error,
        errorUpdatedAt: Date.now(),
        failureCount: state.failureCount + 1,
        failureReason: action.error,
        fetchStatus: 'idle',
        status: 'error',
      }
    case 'invalidate':
      return { ...state, isInvalidated: true }
    case 'setState':
      return { ...state, ...action.state }
  }
}

function getDefaultState<TData, TError>(options: { initialData?: TData }): QueryState<TData, TError> {
  const hasData = options.initialData !== undefined
  return {
    data: options.initialData,
    dataUpdatedAt: hasData ? Date.now() : 0,
    error: null,
    errorUpdatedAt: 0,
    failureCount: 0,
    failureReason: null,
    status: hasData ? 'success' : 'pending',
    fetchStatus: 'idle',
    isInvalidated: false,
  }
}
