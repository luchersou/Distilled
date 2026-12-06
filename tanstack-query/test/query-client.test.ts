import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { QueryClient } from '../src/core/query-client.ts'
import { QueryObserver } from '../src/core/query-observer.ts'

let client: QueryClient

beforeEach(() => {
  vi.useFakeTimers()
  client = new QueryClient()
})
afterEach(() => {
  client.clear()
  vi.useRealTimers()
})

describe('QueryClient', () => {
  it('deduplicates concurrent fetches of the same key', async () => {
    const queryFn = vi.fn(async () => 'todos')
    const [a, b] = await Promise.all([
      client.fetchQuery({ queryKey: ['todos'], queryFn }),
      client.fetchQuery({ queryKey: ['todos'], queryFn }),
    ])
    expect(a).toBe('todos')
    expect(b).toBe('todos')
    expect(queryFn).toHaveBeenCalledTimes(1)
  })

  it('treats keys with the same content as the same query', async () => {
    await client.fetchQuery({ queryKey: ['todos', { page: 1, done: true }], queryFn: () => 'page 1' })
    expect(client.getQueryData(['todos', { done: true, page: 1 }])).toBe('page 1')
  })

  it('fetchQuery serves fresh data from the cache', async () => {
    const queryFn = vi.fn(async () => Date.now())
    await client.fetchQuery({ queryKey: ['now'], queryFn, staleTime: 1000 })
    await client.fetchQuery({ queryKey: ['now'], queryFn, staleTime: 1000 })
    expect(queryFn).toHaveBeenCalledTimes(1)

    vi.advanceTimersByTime(1001)
    await client.fetchQuery({ queryKey: ['now'], queryFn, staleTime: 1000 })
    expect(queryFn).toHaveBeenCalledTimes(2)
  })

  it('passes the key and an AbortSignal to the query function', async () => {
    const queryFn = vi.fn((context: { queryKey: readonly unknown[]; signal: AbortSignal }) => {
      expect(context.signal).toBeInstanceOf(AbortSignal)
      return context.queryKey[1]
    })
    expect(await client.fetchQuery({ queryKey: ['todo', 7], queryFn })).toBe(7)
  })

  it('setQueryData writes the cache, with an updater function', () => {
    client.setQueryData(['count'], 1)
    client.setQueryData<number>(['count'], (old) => (old ?? 0) + 1)
    expect(client.getQueryData(['count'])).toBe(2)
    expect(client.getQueryState(['count'])?.status).toBe('success')
  })

  it('garbage collects unused queries after gcTime', async () => {
    await client.prefetchQuery({ queryKey: ['temp'], queryFn: () => 1, gcTime: 1000 })
    expect(client.getQueryData(['temp'])).toBe(1)
    vi.advanceTimersByTime(1000)
    expect(client.getQueryData(['temp'])).toBeUndefined()
  })

  it('keeps observed queries alive, and collects them after the last observer leaves', async () => {
    const observer = new QueryObserver(client, { queryKey: ['kept'], queryFn: () => 'data', gcTime: 1000 })
    const unsubscribe = observer.subscribe(() => {})
    await vi.advanceTimersByTimeAsync(5000)
    expect(client.getQueryData(['kept'])).toBe('data')

    unsubscribe()
    await vi.advanceTimersByTimeAsync(1000)
    expect(client.getQueryData(['kept'])).toBeUndefined()
  })

  it('invalidateQueries marks matches stale and refetches only active ones', async () => {
    let version = 0
    const queryFn = vi.fn(async () => ++version)
    const observer = new QueryObserver(client, { queryKey: ['todos', 'list'], queryFn, staleTime: Infinity })
    const unsubscribe = observer.subscribe(() => {})
    await client.prefetchQuery({ queryKey: ['todos', 'detail', 1], queryFn: () => 'detail' })
    await vi.advanceTimersByTimeAsync(0)
    expect(observer.getCurrentResult().data).toBe(1)

    await client.invalidateQueries({ queryKey: ['todos'] })
    expect(observer.getCurrentResult().data).toBe(2) // active: refetched
    expect(client.getQueryState(['todos', 'detail', 1])?.isInvalidated).toBe(true) // inactive: just marked
    expect(queryFn).toHaveBeenCalledTimes(2)
    unsubscribe()
  })

  it('keeps showing data while refetching after an error', async () => {
    client.setQueryData(['flaky'], 'old')
    await client.fetchQuery({ queryKey: ['flaky'], queryFn: () => Promise.reject(new Error('down')) }).catch(() => {})
    const state = client.getQueryState(['flaky'])
    expect(state?.status).toBe('error')
    expect(state?.data).toBe('old')
  })

  it('cancelQueries aborts the request and reverts the state', async () => {
    let signal: AbortSignal | undefined
    client.setQueryData(['slow'], 'cached')
    const promise = client.fetchQuery({
      queryKey: ['slow'],
      queryFn: (context) => {
        signal = context.signal
        return new Promise<string>(() => {})
      },
    })
    expect(client.isFetching()).toBe(1)

    await client.cancelQueries({ queryKey: ['slow'] })
    expect(signal?.aborted).toBe(true)
    expect(client.isFetching()).toBe(0)
    expect(client.getQueryState(['slow'])?.status).toBe('success')
    expect(await promise).toBe('cached')
  })

  it('removeQueries drops matching queries', () => {
    client.setQueryData(['a', 1], 1)
    client.setQueryData(['a', 2], 2)
    client.setQueryData(['b'], 3)
    client.removeQueries({ queryKey: ['a'] })
    expect(client.getQueryCache().getAll().map((query) => query.queryKey)).toEqual([['b']])
  })
})
