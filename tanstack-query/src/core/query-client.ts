/**
 * The public entry point: owns the caches and offers imperative operations
 * on them ("read this key", "write that key", "everything under ['todos']
 * is outdated").
 *
 * It also connects the caches to the outside world: once mounted, a window
 * focus or a reconnect is forwarded to every query, which lets each one
 * decide whether to refetch.
 */
import { focusManager } from './focus-manager.ts'
import { MutationCache, type MutationOptions } from './mutation.ts'
import { notifyManager } from './notify-manager.ts'
import { onlineManager } from './online-manager.ts'
import { QueryCache } from './query-cache.ts'
import type {
  DataTag,
  InferDataFromTag,
  QueryFilters,
  QueryKey,
  QueryObserverOptions,
  QueryOptions,
  QueryState,
  Updater,
} from './types.ts'
import { functionalUpdate, hashKey, noop } from './utils.ts'

export interface QueryClientConfig {
  queryCache?: QueryCache
  mutationCache?: MutationCache
  /** Defaults merged under every query's / mutation's own options. */
  defaultOptions?: {
    queries?: Omit<QueryObserverOptions<unknown, Error>, 'queryKey' | 'queryFn' | 'select' | 'initialData'>
    mutations?: Omit<MutationOptions<unknown, Error, unknown, unknown>, 'mutationFn' | 'onMutate' | 'onSuccess' | 'onError' | 'onSettled'>
  }
}

export interface FetchQueryOptions<TQueryFnData = unknown, TError = Error, TQueryKey extends QueryKey = QueryKey>
  extends QueryOptions<TQueryFnData, TError, TQueryKey> {
  /** Return cached data instead of fetching if it is younger than this. Default 0. */
  staleTime?: number
}

export class QueryClient {
  readonly #queryCache: QueryCache
  readonly #mutationCache: MutationCache
  readonly #defaultOptions: NonNullable<QueryClientConfig['defaultOptions']>
  #mountCount = 0
  #unsubscribeFocus: (() => void) | undefined
  #unsubscribeOnline: (() => void) | undefined

  constructor(config: QueryClientConfig = {}) {
    this.#queryCache = config.queryCache ?? new QueryCache()
    this.#mutationCache = config.mutationCache ?? new MutationCache()
    this.#defaultOptions = config.defaultOptions ?? {}
  }

  /** Starts listening to focus and network events (QueryClientProvider calls this). */
  mount(): void {
    if (++this.#mountCount !== 1) return
    this.#unsubscribeFocus = focusManager.subscribe((focused) => {
      if (focused) this.#queryCache.onFocus()
    })
    this.#unsubscribeOnline = onlineManager.subscribe((online) => {
      if (!online) return
      void this.#mutationCache.resumePausedMutations()
      this.#queryCache.onOnline()
    })
  }

  unmount(): void {
    if (--this.#mountCount !== 0) return
    this.#unsubscribeFocus?.()
    this.#unsubscribeOnline?.()
  }

  getQueryCache(): QueryCache {
    return this.#queryCache
  }

  getMutationCache(): MutationCache {
    return this.#mutationCache
  }

  defaultQueryOptions<TQueryFnData, TError, TData, TQueryKey extends QueryKey>(
    options: QueryObserverOptions<TQueryFnData, TError, TData, TQueryKey>,
  ): QueryObserverOptions<TQueryFnData, TError, TData, TQueryKey> {
    return { ...(this.#defaultOptions.queries as object), ...options }
  }

  defaultMutationOptions<TData, TError, TVariables, TContext>(
    options: MutationOptions<TData, TError, TVariables, TContext>,
  ): MutationOptions<TData, TError, TVariables, TContext> {
    return { ...(this.#defaultOptions.mutations as object), ...options }
  }

  /** Reads the cache. With a key from `queryOptions()`, the data type is inferred. */
  getQueryData<TQueryFnData = unknown, TTaggedQueryKey extends QueryKey = QueryKey>(
    queryKey: TTaggedQueryKey,
  ): InferDataFromTag<TTaggedQueryKey, TQueryFnData> | undefined {
    return this.#queryCache.get(hashKey(queryKey))?.state.data as InferDataFromTag<TTaggedQueryKey, TQueryFnData>
  }

  /**
   * Writes the cache directly, e.g. with the response of a mutation. Every
   * observer of the key updates immediately. The updater receives the old
   * data; returning `undefined` leaves the cache untouched.
   */
  setQueryData<TQueryFnData = unknown, TTaggedQueryKey extends QueryKey = QueryKey>(
    queryKey: TTaggedQueryKey,
    updater: Updater<
      InferDataFromTag<TTaggedQueryKey, TQueryFnData> | undefined,
      InferDataFromTag<TTaggedQueryKey, TQueryFnData> | undefined
    >,
  ): InferDataFromTag<TTaggedQueryKey, TQueryFnData> | undefined {
    type TData = InferDataFromTag<TTaggedQueryKey, TQueryFnData>
    const previous = this.getQueryData<TQueryFnData, TTaggedQueryKey>(queryKey)
    const data = functionalUpdate(updater, previous)
    if (data === undefined) return undefined
    const query = this.#queryCache.build<TData, Error, TTaggedQueryKey>(this.defaultQueryOptions({ queryKey }))
    return query.setData(data, { manual: true })
  }

  getQueryState<TQueryFnData = unknown, TError = Error>(queryKey: QueryKey): QueryState<TQueryFnData, TError> | undefined {
    return this.#queryCache.get<TQueryFnData, TError>(hashKey(queryKey))?.state
  }

  /**
   * Imperative fetch (e.g. in a route loader): resolves with the data, from
   * the cache if it is fresh enough, otherwise from the network. Rejects on
   * error. No retries by default, since the caller is waiting.
   */
  fetchQuery<TQueryFnData, TError = Error, TQueryKey extends QueryKey = QueryKey>(
    options: FetchQueryOptions<TQueryFnData, TError, TQueryKey>,
  ): Promise<TQueryFnData> {
    const defaulted = this.defaultQueryOptions<TQueryFnData, TError, TQueryFnData, TQueryKey>({ retry: false, ...options })
    const query = this.#queryCache.build(defaulted)
    return query.isStaleByTime(defaulted.staleTime)
      ? query.fetch(defaulted)
      : Promise.resolve(query.state.data as TQueryFnData)
  }

  /** Like fetchQuery, but never rejects and returns nothing: just warms the cache. */
  prefetchQuery<TQueryFnData, TError = Error, TQueryKey extends QueryKey = QueryKey>(
    options: FetchQueryOptions<TQueryFnData, TError, TQueryKey>,
  ): Promise<void> {
    return this.fetchQuery(options).then(noop, noop)
  }

  /**
   * Marks the matching queries as stale and refetches those currently on
   * screen. The rest refetch when they are next used. This is the usual
   * answer to "a mutation changed this data".
   */
  invalidateQueries(filters: QueryFilters = {}): Promise<void> {
    notifyManager.batch(() => this.#queryCache.findAll(filters).forEach((query) => query.invalidate()))
    return this.refetchQueries({ ...filters, type: 'active' })
  }

  /** Refetches the matching queries now (cancelling fetches already in flight). */
  refetchQueries(filters: QueryFilters = {}): Promise<void> {
    const promises = notifyManager.batch(() =>
      this.#queryCache
        .findAll(filters)
        .filter((query) => !query.isDisabled())
        .map((query) => query.fetch(undefined, { cancelRefetch: true }).catch(noop)),
    )
    return Promise.all(promises).then(noop)
  }

  /** Cancels running fetches and restores the state from before they started. */
  cancelQueries(filters: QueryFilters = {}): Promise<void> {
    const promises = this.#queryCache.findAll(filters).map((query) => query.cancel({ revert: true }))
    return Promise.all(promises).then(noop)
  }

  removeQueries(filters: QueryFilters = {}): void {
    notifyManager.batch(() => this.#queryCache.findAll(filters).forEach((query) => this.#queryCache.remove(query)))
  }

  /** How many matching queries are fetching right now (e.g. for a global spinner). */
  isFetching(filters: QueryFilters = {}): number {
    return this.#queryCache.findAll(filters).filter((query) => query.state.fetchStatus === 'fetching').length
  }

  clear(): void {
    this.#queryCache.clear()
    this.#mutationCache.clear()
  }
}

/**
 * An identity function that exists for the types: it tags the key with the
 * data type, so the same options object can be shared between `useQuery`,
 * `prefetchQuery` and `getQueryData` without repeating type annotations.
 */
export function queryOptions<
  TQueryFnData = unknown,
  TError = Error,
  TData = TQueryFnData,
  TQueryKey extends QueryKey = QueryKey,
>(
  options: QueryObserverOptions<TQueryFnData, TError, TData, TQueryKey>,
): QueryObserverOptions<TQueryFnData, TError, TData, TQueryKey> & { queryKey: DataTag<TQueryKey, TQueryFnData> } {
  return options as QueryObserverOptions<TQueryFnData, TError, TData, TQueryKey> & {
    queryKey: DataTag<TQueryKey, TQueryFnData>
  }
}
