/**
 * Makes a QueryClient available to every hook below it, and mounts it
 * (starts listening to focus and network events) while it is rendered.
 *
 * Plain `createElement` instead of JSX keeps the source a `.ts` file that
 * Node can strip and run without a JSX transform.
 */
import { createContext, createElement, useContext, useEffect, type ReactNode } from 'react'
import type { QueryClient } from '../core/query-client.ts'

const QueryClientContext = createContext<QueryClient | undefined>(undefined)

export function useQueryClient(queryClient?: QueryClient): QueryClient {
  const client = useContext(QueryClientContext)
  if (queryClient) return queryClient
  if (!client) throw new Error('No QueryClient set, use QueryClientProvider to set one')
  return client
}

export interface QueryClientProviderProps {
  client: QueryClient
  children?: ReactNode
}

export function QueryClientProvider({ client, children }: QueryClientProviderProps): ReactNode {
  useEffect(() => {
    client.mount()
    return () => client.unmount()
  }, [client])

  return createElement(QueryClientContext.Provider, { value: client }, children)
}
