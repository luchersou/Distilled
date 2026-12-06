import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { focusManager } from '../src/core/focus-manager.ts'
import { onlineManager } from '../src/core/online-manager.ts'
import { QueryClient } from '../src/core/query-client.ts'
import { QueryObserver } from '../src/core/query-observer.ts'
import type { QueryObserverResult } from '../src/core/types.ts'

let client: QueryClient

beforeEach(() => {
  vi.useFakeTimers()
  client = new QueryClient()
  client.mount()
})
afterEach(() => {
  client.unmount()
  client.clear()
  focusManager.setFocused(undefined)
  onlineManager.setOnline(true)
  vi.useRealTimers()
})

function observe<T>(observer: QueryObserver<any, any, T, any>) {
  const results: Array<QueryObserverResult<T>> = []
  const unsubscribe = observer.subscribe((result) => results.push(result as QueryObserverResult<T>))
  return { results, unsubscribe }
}

describe('QueryObserver', () => {
  it('goes from loading to success, without notifying for unchanged results', async () => {
    const observer = new QueryObserver(client, { queryKey: ['todos'], queryFn: async () => ['a'] })
    expect(observer.getOptimisticResult(observer.options)).toMatchObject({ isLoading: true, fetchStatus: 'fetching' })

    const { results, unsubscribe } = observe(observer)
    await vi.advanceTimersByTimeAsync(0)

    expect(results.map((r) => [r.status, r.fetchStatus])).toEqual([
      ['pending', 'fetching'],
      ['success', 'idle'],
    ])
    expect(observer.getCurrentResult()).toMatchObject({ data: ['a'], isSuccess: true, isLoading: false, isStale: true })
    unsubscribe()
  })

  it('does not fetch when disabled, and fetches once enabled', async () => {
    const queryFn = vi.fn(async () => 1)
    const observer = new QueryObserver(client, { queryKey: ['lazy'], queryFn, enabled: false })
    const { unsubscribe } = observe(observer)
    await vi.advanceTimersByTimeAsync(0)
    expect(queryFn).not.toHaveBeenCalled()
    expect(observer.getCurrentResult()).toMatchObject({ status: 'pending', fetchStatus: 'idle' })

    observer.setOptions({ queryKey: ['lazy'], queryFn, enabled: true })
    await vi.advanceTimersByTimeAsync(0)
    expect(observer.getCurrentResult().data).toBe(1)
    unsubscribe()
  })

  it('fetches the new key when the key changes', async () => {
    const observer = new QueryObserver(client, { queryKey: ['todo', 1], queryFn: ({ queryKey }) => `todo ${queryKey[1]}` })
    const { unsubscribe } = observe(observer)
    await vi.advanceTimersByTimeAsync(0)
    observer.setOptions({ queryKey: ['todo', 2], queryFn: ({ queryKey }) => `todo ${queryKey[1]}` })
    await vi.advanceTimersByTimeAsync(0)
    expect(observer.getCurrentResult().data).toBe('todo 2')
    unsubscribe()
  })

  it('becomes stale after staleTime, then refetches on window focus', async () => {
    const queryFn = vi.fn(async () => 'data')
    const observer = new QueryObserver(client, { queryKey: ['fresh'], queryFn, staleTime: 1000 })
    const { unsubscribe } = observe(observer)
    await vi.advanceTimersByTimeAsync(0)
    expect(observer.getCurrentResult().isStale).toBe(false)

    focusManager.setFocused(true) // fresh data: focus does not refetch
    await vi.advanceTimersByTimeAsync(0)
    expect(queryFn).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(1001)
    expect(observer.getCurrentResult().isStale).toBe(true)

    focusManager.setFocused(false)
    focusManager.setFocused(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(queryFn).toHaveBeenCalledTimes(2)
    unsubscribe()
  })

  it('refetches on reconnect', async () => {
    const queryFn = vi.fn(async () => 'data')
    const observer = new QueryObserver(client, { queryKey: ['net'], queryFn })
    const { unsubscribe } = observe(observer)
    await vi.advanceTimersByTimeAsync(0)
    onlineManager.setOnline(false)
    onlineManager.setOnline(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(queryFn).toHaveBeenCalledTimes(2)
    unsubscribe()
  })

  it('pauses while offline and fetches when back online', async () => {
    onlineManager.setOnline(false)
    const observer = new QueryObserver(client, { queryKey: ['offline'], queryFn: async () => 'late' })
    const { unsubscribe } = observe(observer)
    await vi.advanceTimersByTimeAsync(0)
    expect(observer.getCurrentResult()).toMatchObject({ fetchStatus: 'paused', isPaused: true, status: 'pending' })

    onlineManager.setOnline(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(observer.getCurrentResult()).toMatchObject({ fetchStatus: 'idle', data: 'late' })
    unsubscribe()
  })

  it('polls with refetchInterval, and stops on unsubscribe', async () => {
    const queryFn = vi.fn(async () => Date.now())
    const observer = new QueryObserver(client, { queryKey: ['poll'], queryFn, refetchInterval: 100 })
    const { unsubscribe } = observe(observer)
    await vi.advanceTimersByTimeAsync(350)
    expect(queryFn.mock.calls.length).toBeGreaterThanOrEqual(3)

    unsubscribe()
    const calls = queryFn.mock.calls.length
    await vi.advanceTimersByTimeAsync(1000)
    expect(queryFn).toHaveBeenCalledTimes(calls)
  })

  it('derives data with select', async () => {
    const observer = new QueryObserver(client, {
      queryKey: ['users'],
      queryFn: async () => [{ name: 'ada' }, { name: 'alan' }],
      select: (users) => users.map((user) => user.name),
    })
    const { unsubscribe } = observe(observer)
    await vi.advanceTimersByTimeAsync(0)
    expect(observer.getCurrentResult().data).toEqual(['ada', 'alan'])
    unsubscribe()
  })

  it('keeps data references when a refetch returns equal data (structural sharing)', async () => {
    const observer = new QueryObserver(client, { queryKey: ['shared'], queryFn: async () => ({ items: [{ id: 1 }] }) })
    const { results, unsubscribe } = observe(observer)
    await vi.advanceTimersByTimeAsync(0)
    const first = observer.getCurrentResult().data

    await observer.refetch()
    expect(observer.getCurrentResult().data).toBe(first)
    // Two transitions for the refetch (fetching → idle), same data object.
    expect(results.at(-1)?.data).toBe(first)
    unsubscribe()
  })

  it('shares one fetch between observers of the same key', async () => {
    const queryFn = vi.fn(async () => 'once')
    const a = new QueryObserver(client, { queryKey: ['shared-key'], queryFn })
    const b = new QueryObserver(client, { queryKey: ['shared-key'], queryFn })
    const subA = observe(a)
    const subB = observe(b)
    await vi.advanceTimersByTimeAsync(0)
    expect(queryFn).toHaveBeenCalledTimes(1)
    expect(b.getCurrentResult().data).toBe('once')
    subA.unsubscribe()
    subB.unsubscribe()
  })
})
