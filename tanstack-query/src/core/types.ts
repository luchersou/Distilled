/**
 * Shared types. The generic parameters used everywhere:
 *
 *   TQueryFnData — what the query function resolves to (what the cache stores)
 *   TError       — the error type (defaults to Error)
 *   TData        — what the component receives, after the optional `select`
 *   TQueryKey    — the exact key tuple
 */

export type QueryKey = ReadonlyArray<unknown>

declare const dataTagSymbol: unique symbol

/**
 * A query key that also remembers, at the type level, the data stored under
 * it. `queryOptions()` returns keys tagged this way, so
 * `client.getQueryData(todoOptions.queryKey)` is typed without annotations.
 */
export type DataTag<TKey extends QueryKey, TData> = TKey & { readonly [dataTagSymbol]: TData }

/** The data type a tagged key carries, or `Fallback` for a plain key. */
export type InferDataFromTag<TKey, Fallback> = TKey extends DataTag<QueryKey, infer TData> ? TData : Fallback

/** "Is there data?" — independent from whether a request is running. */
export type QueryStatus = 'pending' | 'error' | 'success'

/** "Is a request running?" — `paused` means it wants to, but the device is offline. */
export type FetchStatus = 'fetching' | 'paused' | 'idle'

export interface QueryFunctionContext<TQueryKey extends QueryKey = QueryKey> {
  readonly queryKey: TQueryKey
  /** Aborted when the query is cancelled; pass it to `fetch` to cancel the HTTP request too. */
  readonly signal: AbortSignal
}

export type QueryFunction<TQueryFnData = unknown, TQueryKey extends QueryKey = QueryKey> = (
  context: QueryFunctionContext<TQueryKey>,
) => TQueryFnData | Promise<TQueryFnData>

export type RetryValue<TError> = boolean | number | ((failureCount: number, error: TError) => boolean)
export type RetryDelayValue<TError> = number | ((failureCount: number, error: TError) => number)

/** Options that belong to the Query itself (shared by every observer of the key). */
export interface QueryOptions<TQueryFnData = unknown, TError = Error, TQueryKey extends QueryKey = QueryKey> {
  queryKey: TQueryKey
  queryFn?: QueryFunction<TQueryFnData, TQueryKey>
  /** Default 3. */
  retry?: RetryValue<TError>
  /** Default: exponential backoff, 1s, 2s, 4s... capped at 30s. */
  retryDelay?: RetryDelayValue<TError>
  /** How long an unused query stays cached. Default 5 minutes. */
  gcTime?: number
  /** Reuse unchanged parts of the previous data. Default true. */
  structuralSharing?: boolean
  /** Seeds the cache, as if the query had already succeeded. */
  initialData?: TQueryFnData
}

/** Options that belong to one observer (one component using the query). */
export interface QueryObserverOptions<
  TQueryFnData = unknown,
  TError = Error,
  TData = TQueryFnData,
  TQueryKey extends QueryKey = QueryKey,
> extends QueryOptions<TQueryFnData, TError, TQueryKey> {
  /** `false` keeps the observer from fetching automatically. Default true. */
  enabled?: boolean
  /** How long data counts as fresh. Default 0: always stale, so refetch triggers fire. */
  staleTime?: number
  /** Poll every N ms. */
  refetchInterval?: number | false
  refetchOnMount?: boolean | 'always'
  refetchOnWindowFocus?: boolean | 'always'
  refetchOnReconnect?: boolean | 'always'
  /** Derives what the component sees from the cached data. */
  select?: (data: TQueryFnData) => TData
}

export interface QueryState<TData = unknown, TError = Error> {
  data: TData | undefined
  dataUpdatedAt: number
  error: TError | null
  errorUpdatedAt: number
  /** Failed attempts of the current fetch (resets when a new fetch starts). */
  failureCount: number
  failureReason: TError | null
  status: QueryStatus
  fetchStatus: FetchStatus
  /** Set by `invalidateQueries`: stale regardless of `staleTime`. */
  isInvalidated: boolean
}

interface BaseQueryObserverResult<TData, TError> {
  data: TData | undefined
  error: TError | null
  status: QueryStatus
  fetchStatus: FetchStatus
  dataUpdatedAt: number
  failureCount: number
  failureReason: TError | null
  isPending: boolean
  isSuccess: boolean
  isError: boolean
  isFetching: boolean
  isPaused: boolean
  /** First load: no data yet *and* fetching. */
  isLoading: boolean
  /** Background refresh: data already shown *and* fetching. */
  isRefetching: boolean
  isStale: boolean
  refetch: () => Promise<QueryObserverResult<TData, TError>>
}

/**
 * A discriminated union, so checking `isSuccess` (or `status`) narrows
 * `data` to `TData` and `error` to `null`.
 */
export type QueryObserverResult<TData = unknown, TError = Error> =
  | (BaseQueryObserverResult<TData, TError> & {
      status: 'pending'
      isPending: true
      isSuccess: false
      isError: false
      data: undefined
      error: null
    })
  | (BaseQueryObserverResult<TData, TError> & {
      status: 'error'
      isPending: false
      isSuccess: false
      isError: true
      error: TError
    })
  | (BaseQueryObserverResult<TData, TError> & {
      status: 'success'
      isPending: false
      isSuccess: true
      isError: false
      data: TData
      error: null
    })

export interface QueryFilters {
  /** Matches keys that *start with* this key, unless `exact` is set. */
  queryKey?: QueryKey
  exact?: boolean
  /** Active = has at least one enabled observer. */
  type?: 'all' | 'active' | 'inactive'
  stale?: boolean
  predicate?: (query: { queryKey: QueryKey }) => boolean
}

export type Updater<TInput, TOutput> = TOutput | ((input: TInput) => TOutput)
