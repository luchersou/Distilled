/**
 * The store of all queries, indexed by the hash of their key.
 *
 * `build()` is "get or create": that is what guarantees one Query per key.
 * The cache also answers filter questions ("every query whose key starts
 * with ['todos']"), which is how `invalidateQueries` and friends find their
 * targets.
 */
import { notifyManager } from './notify-manager.ts'
import { Query } from './query.ts'
import { Subscribable } from './subscribable.ts'
import type { QueryFilters, QueryKey, QueryOptions, QueryState } from './types.ts'
import { hashKey, partialMatchKey } from './utils.ts'

export interface QueryCacheEvent {
  type: 'added' | 'removed' | 'updated' | 'observerAdded' | 'observerRemoved'
  query: Query<any, any, any>
}

export class QueryCache extends Subscribable<(event: QueryCacheEvent) => void> {
  readonly #queries = new Map<string, Query<any, any, any>>()

  build<TQueryFnData, TError, TQueryKey extends QueryKey>(
    options: QueryOptions<TQueryFnData, TError, TQueryKey>,
    state?: QueryState<TQueryFnData, TError>,
  ): Query<TQueryFnData, TError, TQueryKey> {
    const queryHash = hashKey(options.queryKey)
    let query = this.get<TQueryFnData, TError, TQueryKey>(queryHash)
    if (!query) {
      query = new Query({ cache: this, queryKey: options.queryKey, queryHash, options, state })
      this.add(query)
    }
    return query
  }

  add(query: Query<any, any, any>): void {
    if (this.#queries.has(query.queryHash)) return
    this.#queries.set(query.queryHash, query)
    this.notify({ type: 'added', query })
  }

  remove(query: Query<any, any, any>): void {
    if (this.#queries.get(query.queryHash) !== query) return
    query.destroy()
    this.#queries.delete(query.queryHash)
    this.notify({ type: 'removed', query })
  }

  get<TQueryFnData = unknown, TError = Error, TQueryKey extends QueryKey = QueryKey>(
    queryHash: string,
  ): Query<TQueryFnData, TError, TQueryKey> | undefined {
    return this.#queries.get(queryHash)
  }

  getAll(): Array<Query<any, any, any>> {
    return [...this.#queries.values()]
  }

  /** The first match; keys match exactly unless `exact: false` is passed. */
  find(filters: QueryFilters): Query<any, any, any> | undefined {
    return this.getAll().find((query) => matchQuery({ exact: true, ...filters }, query))
  }

  findAll(filters: QueryFilters = {}): Array<Query<any, any, any>> {
    return this.getAll().filter((query) => matchQuery(filters, query))
  }

  notify(event: QueryCacheEvent): void {
    notifyManager.batch(() => this.listeners.forEach((listener) => listener(event)))
  }

  onFocus(): void {
    notifyManager.batch(() => this.getAll().forEach((query) => query.onFocus()))
  }

  onOnline(): void {
    notifyManager.batch(() => this.getAll().forEach((query) => query.onOnline()))
  }

  clear(): void {
    notifyManager.batch(() => this.getAll().forEach((query) => this.remove(query)))
  }
}

export function matchQuery(filters: QueryFilters, query: Query<any, any, any>): boolean {
  const { queryKey, exact, type = 'all', stale, predicate } = filters

  if (queryKey) {
    if (exact ? query.queryHash !== hashKey(queryKey) : !partialMatchKey(query.queryKey, queryKey)) return false
  }
  if (type !== 'all' && query.isActive() !== (type === 'active')) return false
  if (stale !== undefined && query.isStale() !== stale) return false
  if (predicate && !predicate(query)) return false
  return true
}
