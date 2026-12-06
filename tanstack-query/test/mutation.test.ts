import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MutationObserver } from '../src/core/mutation-observer.ts'
import { QueryClient } from '../src/core/query-client.ts'

interface Todo {
  id: number
  title: string
}

let client: QueryClient

beforeEach(() => {
  client = new QueryClient()
})
afterEach(() => client.clear())

describe('mutations', () => {
  it('runs the lifecycle callbacks in order', async () => {
    const calls: string[] = []
    const observer = new MutationObserver(client, {
      mutationFn: async (title: string) => ({ id: 1, title }),
      onMutate: () => {
        calls.push('onMutate')
        return 'ctx'
      },
      onSuccess: (data, variables, context) => calls.push(`onSuccess ${data.title} ${variables} ${context}`),
      onSettled: (_data, error) => calls.push(`onSettled ${error}`),
    })
    const unsubscribe = observer.subscribe(() => {})

    await observer.mutate('write tests', { onSuccess: () => calls.push('mutate.onSuccess') })
    expect(calls).toEqual(['onMutate', 'onSuccess write tests write tests ctx', 'onSettled null', 'mutate.onSuccess'])
    expect(observer.getCurrentResult()).toMatchObject({ status: 'success', isSuccess: true, data: { id: 1 } })
    unsubscribe()
  })

  it('reports errors and does not retry by default', async () => {
    const mutationFn = vi.fn(() => Promise.reject(new Error('nope')))
    const observer = new MutationObserver(client, { mutationFn })
    await expect(observer.mutate()).rejects.toThrow('nope')
    expect(mutationFn).toHaveBeenCalledTimes(1)
    expect(observer.getCurrentResult()).toMatchObject({ isError: true, failureCount: 1 })

    observer.reset()
    expect(observer.getCurrentResult()).toMatchObject({ isIdle: true, error: null })
  })

  it('supports optimistic updates with rollback', async () => {
    client.setQueryData<Todo[]>(['todos'], [{ id: 1, title: 'existing' }])
    const seen: Array<Todo[] | undefined> = []

    const observer = new MutationObserver(client, {
      mutationFn: async (_todo: Todo): Promise<Todo> => {
        seen.push(client.getQueryData<Todo[]>(['todos']))
        throw new Error('server refused')
      },
      onMutate: (todo) => {
        const previous = client.getQueryData<Todo[]>(['todos'])
        client.setQueryData<Todo[]>(['todos'], (old = []) => [...old, todo])
        return { previous }
      },
      onError: (_error, _todo, context) => {
        client.setQueryData(['todos'], context?.previous)
      },
    })

    await observer.mutate({ id: 2, title: 'optimistic' }).catch(() => {})
    expect(seen[0]?.map((todo) => todo.title)).toEqual(['existing', 'optimistic'])
    expect(client.getQueryData<Todo[]>(['todos'])?.map((todo) => todo.title)).toEqual(['existing'])
  })

  it('awaits onSettled before flipping to success (e.g. an invalidation)', async () => {
    let resolveInvalidation!: () => void
    const observer = new MutationObserver(client, {
      mutationFn: async () => 'saved',
      onSettled: () => new Promise<void>((resolve) => (resolveInvalidation = resolve)),
    })
    const promise = observer.mutate()
    await vi.waitFor(() => expect(resolveInvalidation).toBeDefined())
    expect(observer.getCurrentResult().isPending).toBe(true)

    resolveInvalidation()
    await promise
    expect(observer.getCurrentResult().isSuccess).toBe(true)
  })
})
