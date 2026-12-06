// Core: framework-agnostic.
export { QueryClient, queryOptions, type FetchQueryOptions, type QueryClientConfig } from './core/query-client.ts'
export { QueryCache, type QueryCacheEvent } from './core/query-cache.ts'
export { Query } from './core/query.ts'
export { QueryObserver } from './core/query-observer.ts'
export {
  Mutation,
  MutationCache,
  type MutationOptions,
  type MutationState,
  type MutationStatus,
} from './core/mutation.ts'
export { MutationObserver, type MutateOptions, type MutationObserverResult } from './core/mutation-observer.ts'
export { CancelledError } from './core/retryer.ts'
export { focusManager } from './core/focus-manager.ts'
export { onlineManager } from './core/online-manager.ts'
export { notifyManager } from './core/notify-manager.ts'
export { hashKey, partialMatchKey, replaceEqualDeep } from './core/utils.ts'
export type * from './core/types.ts'

// React adapter.
export { QueryClientProvider, useQueryClient, type QueryClientProviderProps } from './react/query-client-provider.ts'
export { useQuery } from './react/use-query.ts'
export { useMutation, type UseMutationResult } from './react/use-mutation.ts'
