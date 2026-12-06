/**
 * Connects a MutationObserver to React, the same way `useQuery` does.
 *
 * Two ways to start the mutation: `mutate` swallows the rejection (the
 * error is in the result, and an event handler has nowhere to catch it),
 * while `mutateAsync` returns the promise for callers that want to await it.
 */
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react'
import type { MutationOptions } from '../core/mutation.ts'
import { MutationObserver, type MutateOptions, type MutationObserverResult } from '../core/mutation-observer.ts'
import { notifyManager } from '../core/notify-manager.ts'
import type { QueryClient } from '../core/query-client.ts'
import { noop } from '../core/utils.ts'
import { useQueryClient } from './query-client-provider.ts'

export interface UseMutationResult<TData, TError, TVariables, TContext>
  extends Omit<MutationObserverResult<TData, TError, TVariables, TContext>, 'mutate'> {
  mutate: (variables: TVariables, options?: MutateOptions<TData, TError, TVariables, TContext>) => void
  mutateAsync: MutationObserverResult<TData, TError, TVariables, TContext>['mutate']
}

export function useMutation<TData = unknown, TError = Error, TVariables = void, TContext = unknown>(
  options: MutationOptions<TData, TError, TVariables, TContext>,
  queryClient?: QueryClient,
): UseMutationResult<TData, TError, TVariables, TContext> {
  const client = useQueryClient(queryClient)
  const [observer] = useState(() => new MutationObserver<TData, TError, TVariables, TContext>(client, options))

  useEffect(() => {
    observer.setOptions(options)
  }, [observer, options])

  const result = useSyncExternalStore(
    useCallback((onStoreChange) => observer.subscribe(notifyManager.batchCalls(onStoreChange)), [observer]),
    () => observer.getCurrentResult(),
  )

  const mutate = useCallback(
    (variables: TVariables, mutateOptions?: MutateOptions<TData, TError, TVariables, TContext>) => {
      observer.mutate(variables, mutateOptions).catch(noop)
    },
    [observer],
  )

  return { ...result, mutate, mutateAsync: result.mutate }
}
