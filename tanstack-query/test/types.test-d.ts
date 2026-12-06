import { describe, expectTypeOf, it } from 'vitest'
import {
  MutationObserver,
  QueryClient,
  QueryObserver,
  queryOptions,
  useMutation,
  useQuery,
  type QueryObserverResult,
} from '../src/index.ts'

const client = new QueryClient()

interface Todo {
  id: number
  title: string
}

describe('type inference', () => {
  it('infers data from the query function', () => {
    const observer = new QueryObserver(client, { queryKey: ['todos'], queryFn: async (): Promise<Todo[]> => [] })
    expectTypeOf(observer.getCurrentResult().data).toEqualTypeOf<Todo[] | undefined>()
  })

  it('infers data from select', () => {
    const observer = new QueryObserver(client, {
      queryKey: ['todos'],
      queryFn: async (): Promise<Todo[]> => [],
      select: (todos) => todos.length,
    })
    expectTypeOf(observer.getCurrentResult().data).toEqualTypeOf<number | undefined>()
  })

  it('narrows data and error through the status', () => {
    const result = {} as QueryObserverResult<Todo[], TypeError>
    if (result.isSuccess) {
      expectTypeOf(result.data).toEqualTypeOf<Todo[]>()
      expectTypeOf(result.error).toEqualTypeOf<null>()
    }
    if (result.status === 'error') expectTypeOf(result.error).toEqualTypeOf<TypeError>()
    if (result.isPending) expectTypeOf(result.data).toEqualTypeOf<undefined>()
  })

  it('types the query function context with the key', () => {
    new QueryObserver(client, {
      queryKey: ['todo', 1] as const,
      queryFn: ({ queryKey, signal }) => {
        expectTypeOf(queryKey).toEqualTypeOf<readonly ['todo', 1]>()
        expectTypeOf(signal).toEqualTypeOf<AbortSignal>()
        return 'ok'
      },
    })
  })

  it('queryOptions tags the key, so the cache is typed without annotations', () => {
    const todoOptions = queryOptions({ queryKey: ['todos'], queryFn: async (): Promise<Todo[]> => [] })
    expectTypeOf(client.getQueryData(todoOptions.queryKey)).toEqualTypeOf<Todo[] | undefined>()

    client.setQueryData(todoOptions.queryKey, (old) => {
      expectTypeOf(old).toEqualTypeOf<Todo[] | undefined>()
      return old
    })
    // @ts-expect-error the tagged key only accepts Todo[]
    client.setQueryData(todoOptions.queryKey, 'not todos')

    // A plain key falls back to the explicit generic (or unknown).
    expectTypeOf(client.getQueryData(['todos'])).toEqualTypeOf<unknown>()
    expectTypeOf(client.getQueryData<Todo[]>(['todos'])).toEqualTypeOf<Todo[] | undefined>()
  })

  it('fetchQuery resolves to the query function data', () => {
    expectTypeOf(client.fetchQuery({ queryKey: ['n'], queryFn: () => 42 })).toEqualTypeOf<Promise<number>>()
  })

  it('types mutations end to end', () => {
    const observer = new MutationObserver(client, {
      mutationFn: async (title: string): Promise<Todo> => ({ id: 1, title }),
      onMutate: () => ({ snapshot: [] as Todo[] }),
      onError: (error, variables, context) => {
        expectTypeOf(error).toEqualTypeOf<Error>()
        expectTypeOf(variables).toEqualTypeOf<string>()
        expectTypeOf(context).toEqualTypeOf<{ snapshot: Todo[] } | undefined>()
      },
    })
    expectTypeOf(observer.mutate).parameter(0).toEqualTypeOf<string>()
    expectTypeOf(observer.mutate).returns.toEqualTypeOf<Promise<Todo>>()
  })

  it('types the React hooks', () => {
    // Only the types are checked here: hooks are not called outside a component.
    type QueryHookResult = ReturnType<typeof useQuery<Todo[], Error, number>>
    expectTypeOf<QueryHookResult['data']>().toEqualTypeOf<number | undefined>()

    type MutationHookResult = ReturnType<typeof useMutation<Todo, Error, string>>
    expectTypeOf<MutationHookResult['mutate']>().parameter(0).toEqualTypeOf<string>()
    expectTypeOf<MutationHookResult['mutateAsync']>().returns.toEqualTypeOf<Promise<Todo>>()
  })
})
