/**
 * The whole React adapter for queries: the core does all the work, the hook
 * only connects a QueryObserver to React's rendering.
 *
 * - The observer is created once per component (`useState` initializer).
 * - `useSyncExternalStore` subscribes to it. Subscribing is what "mounts"
 *   the observer (starts the fetch and timers); unsubscribing on unmount
 *   lets the query be garbage collected. Notifications go through
 *   `notifyManager.batchCalls`, so one action re-renders every affected
 *   component in one pass.
 * - The value returned comes from `getOptimisticResult`, computed during
 *   render with the *current* options: when the key changes, this render
 *   already shows the new key's state instead of the old one.
 */
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react'
import { notifyManager } from '../core/notify-manager.ts'
import type { QueryClient } from '../core/query-client.ts'
import { QueryObserver } from '../core/query-observer.ts'
import type { QueryKey, QueryObserverOptions, QueryObserverResult } from '../core/types.ts'
import { useQueryClient } from './query-client-provider.ts'

export function useQuery<TQueryFnData = unknown, TError = Error, TData = TQueryFnData, TQueryKey extends QueryKey = QueryKey>(
  options: QueryObserverOptions<TQueryFnData, TError, TData, TQueryKey>,
  queryClient?: QueryClient,
): QueryObserverResult<TData, TError> {
  const client = useQueryClient(queryClient)
  const [observer] = useState(() => new QueryObserver<TQueryFnData, TError, TData, TQueryKey>(client, options))

  const result = observer.getOptimisticResult(options)

  useSyncExternalStore(
    useCallback((onStoreChange) => observer.subscribe(notifyManager.batchCalls(onStoreChange)), [observer]),
    () => observer.getCurrentResult(),
  )

  // Options are a new object on every render; the observer compares what matters.
  useEffect(() => {
    observer.setOptions(options)
  }, [observer, options])

  return result
}
