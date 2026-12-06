// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { QueryClient, QueryClientProvider, useMutation, useQuery } from '../src/index.ts'

let client: QueryClient

beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
})
afterEach(() => {
  cleanup()
  client.clear()
})

function wrapper({ children }: { children?: ReactNode }) {
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>
}

describe('React adapter', () => {
  it('renders loading, then data', async () => {
    function Todos() {
      const { data, isLoading } = useQuery({ queryKey: ['todos'], queryFn: async () => ['write tests'] })
      if (isLoading) return <p>loading</p>
      return <ul>{data?.map((todo) => <li key={todo}>{todo}</li>)}</ul>
    }
    render(<Todos />, { wrapper })

    // Optimistic result: the very first render already shows the loading state.
    expect(screen.getByText('loading')).toBeTruthy()
    expect(await screen.findByText('write tests')).toBeTruthy()
  })

  it('shares one request between components using the same key', async () => {
    const queryFn = vi.fn(async () => 'shared')
    function Item({ id }: { id: string }) {
      const { data } = useQuery({ queryKey: ['shared'], queryFn })
      return <p>{`${id}: ${data ?? '...'}`}</p>
    }
    render(
      <>
        <Item id="a" />
        <Item id="b" />
      </>,
      { wrapper },
    )
    expect(await screen.findByText('a: shared')).toBeTruthy()
    expect(screen.getByText('b: shared')).toBeTruthy()
    expect(queryFn).toHaveBeenCalledTimes(1)
  })

  it('a mutation that invalidates refreshes the query on screen', async () => {
    let todos = ['first']
    let release!: () => void
    function App() {
      const query = useQuery({ queryKey: ['todos'], queryFn: async () => [...todos] })
      const mutation = useMutation({
        mutationFn: async (title: string) => {
          await new Promise<void>((resolve) => (release = resolve))
          todos = [...todos, title]
        },
        onSuccess: () => client.invalidateQueries({ queryKey: ['todos'] }),
      })
      return (
        <>
          <p>{query.data?.join(', ') ?? 'loading'}</p>
          <button onClick={() => mutation.mutate('second')}>{mutation.isPending ? 'saving' : 'add'}</button>
        </>
      )
    }
    render(<App />, { wrapper })
    expect(await screen.findByText('first')).toBeTruthy()

    fireEvent.click(screen.getByText('add'))
    expect(await screen.findByText('saving')).toBeTruthy()
    release()
    expect(await screen.findByText('first, second')).toBeTruthy()
    expect(await screen.findByText('add')).toBeTruthy()
  })

  it('shows errors in the result', async () => {
    const { result } = renderHook(
      () => useQuery({ queryKey: ['broken'], queryFn: () => Promise.reject(new Error('boom')) }),
      { wrapper },
    )
    await vi.waitFor(() => expect(result.current.isError).toBe(true))
    expect(result.current.error?.message).toBe('boom')
  })

  it('switches to the new key when it changes', async () => {
    const { result, rerender } = renderHook(
      ({ id }: { id: number }) => useQuery({ queryKey: ['todo', id], queryFn: async () => `todo ${id}` }),
      { wrapper, initialProps: { id: 1 } },
    )
    await vi.waitFor(() => expect(result.current.data).toBe('todo 1'))

    rerender({ id: 2 })
    // The render after the key change already belongs to the new key.
    expect(result.current.data).toBeUndefined()
    expect(result.current.isLoading).toBe(true)
    await vi.waitFor(() => expect(result.current.data).toBe('todo 2'))
  })

  it('refetches on window focus through the provider', async () => {
    const queryFn = vi.fn(async () => 'data')
    const { result } = renderHook(() => useQuery({ queryKey: ['focus'], queryFn }), { wrapper })
    await vi.waitFor(() => expect(result.current.isSuccess).toBe(true))

    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange', { bubbles: true }))
    })
    await vi.waitFor(() => expect(queryFn).toHaveBeenCalledTimes(2))
  })

  it('throws without a QueryClientProvider', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(() => renderHook(() => useQuery({ queryKey: ['x'], queryFn: () => 1 }))).toThrow(/QueryClientProvider/)
    vi.restoreAllMocks()
  })
})
