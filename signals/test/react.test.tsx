// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { StrictMode, useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { batch, computed, signal, useComputed, useSignal, useSignalEffect, useSignals } from '../src/react/index.ts'

afterEach(cleanup)

/** Counts renders per name. */
function renderCounter() {
  const counts: Record<string, number> = {}
  return { counts, hit: (name: string) => (counts[name] = (counts[name] ?? 0) + 1) }
}

describe('useSignals', () => {
  it('re-renders a component when a signal it read changes', () => {
    const count = signal(0)
    function Counter() {
      useSignals()
      return <p>count: {count.value}</p>
    }
    render(<Counter />)
    expect(screen.getByText('count: 0')).toBeTruthy()
    act(() => {
      count.value = 1
    })
    expect(screen.getByText('count: 1')).toBeTruthy()
  })

  it('re-renders only the components that read the signal', () => {
    const a = signal('a')
    const b = signal('b')
    const { counts, hit } = renderCounter()
    function ReadsA() {
      useSignals()
      hit('A')
      return <span>{a.value}</span>
    }
    function ReadsB() {
      useSignals()
      hit('B')
      return <span>{b.value}</span>
    }
    render(
      <>
        <ReadsA />
        <ReadsB />
      </>,
    )
    act(() => {
      a.value = 'a2'
    })
    expect(counts).toEqual({ A: 2, B: 1 })
    expect(screen.getByText('a2')).toBeTruthy()
  })

  it('does not attribute a child’s reads to its parent', () => {
    const inner = signal(0)
    const { counts, hit } = renderCounter()
    function Child() {
      useSignals()
      hit('child')
      return <i>{inner.value}</i>
    }
    function Parent() {
      useSignals()
      hit('parent')
      return (
        <div>
          <Child />
        </div>
      )
    }
    render(<Parent />)
    act(() => {
      inner.value = 1
    })
    expect(counts).toEqual({ parent: 1, child: 2 })
  })

  it('renders once for several writes in a batch', () => {
    const first = signal('Ada')
    const last = signal('Lovelace')
    const { counts, hit } = renderCounter()
    function Name() {
      useSignals()
      hit('name')
      return <p>{`${first.value} ${last.value}`}</p>
    }
    render(<Name />)
    act(() => {
      batch(() => {
        first.value = 'Grace'
        last.value = 'Hopper'
      })
    })
    expect(screen.getByText('Grace Hopper')).toBeTruthy()
    expect(counts.name).toBe(2)
  })

  it('does not re-render when a computed it reads keeps its value', () => {
    const n = signal(2)
    const parity = computed(() => (n.value % 2 === 0 ? 'even' : 'odd'))
    const { counts, hit } = renderCounter()
    function Parity() {
      useSignals()
      hit('parity')
      return <p>{parity.value}</p>
    }
    render(<Parity />)
    act(() => {
      n.value = 4
    })
    expect(counts.parity).toBe(1)
  })

  it('stops listening on unmount', () => {
    const watched = vi.fn()
    const unwatched = vi.fn()
    const s = signal(0, { watched, unwatched })
    function Reader() {
      useSignals()
      return <p>{s.value}</p>
    }
    const { unmount } = render(<Reader />)
    expect(watched).toHaveBeenCalledOnce()
    unmount()
    expect(unwatched).toHaveBeenCalledOnce()
  })

  it('keeps working under StrictMode', () => {
    const count = signal(0)
    function Counter() {
      useSignals()
      return <p>strict {count.value}</p>
    }
    render(
      <StrictMode>
        <Counter />
      </StrictMode>,
    )
    act(() => {
      count.value = 5
    })
    expect(screen.getByText('strict 5')).toBeTruthy()
  })

  it('ends tracking at the end of a scope with `using`', () => {
    const tracked = signal(0)
    const notTracked = signal(0)
    const { counts, hit } = renderCounter()
    function Scoped() {
      hit('scoped')
      let text: string
      {
        using _ = useSignals()
        text = `${tracked.value}`
      }
      return <p>{`${text} ${notTracked.value}`}</p>
    }
    render(<Scoped />)
    act(() => {
      notTracked.value = 1
    })
    expect(counts.scoped).toBe(1)
    act(() => {
      tracked.value = 1
    })
    expect(screen.getByText('1 1')).toBeTruthy()
  })
})

describe('signals as JSX children', () => {
  it('updates the text without re-rendering the parent', () => {
    const count = signal(0)
    const { counts, hit } = renderCounter()
    function Parent() {
      hit('parent')
      return <p data-testid="p">value: {count}</p>
    }
    render(<Parent />)
    expect(screen.getByTestId('p').textContent).toBe('value: 0')
    act(() => {
      count.value = 7
    })
    expect(screen.getByTestId('p').textContent).toBe('value: 7')
    expect(counts.parent).toBe(1)
  })

  it('renders computeds the same way', () => {
    const n = signal(2)
    const squared = computed(() => n.value ** 2)
    render(<b data-testid="b">{squared}</b>)
    act(() => {
      n.value = 3
    })
    expect(screen.getByTestId('b').textContent).toBe('9')
  })
})

describe('hooks', () => {
  it('useSignal keeps one signal per component instance', () => {
    function Clicker() {
      useSignals()
      const clicks = useSignal(0)
      return <button onClick={() => clicks.value++}>clicked {clicks.value}</button>
    }
    render(
      <>
        <Clicker />
        <Clicker />
      </>,
    )
    const [first] = screen.getAllByRole('button')
    fireEvent.click(first!)
    fireEvent.click(first!)
    expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual(['clicked 2', 'clicked 0'])
  })

  it('useComputed uses the latest closure', () => {
    const base = signal(1)
    function Multiplied() {
      useSignals()
      const [factor, setFactor] = useState(2)
      const product = useComputed(() => base.value * factor)
      return <button onClick={() => setFactor(10)}>product {product.value}</button>
    }
    render(<Multiplied />)
    act(() => {
      base.value = 3
    })
    expect(screen.getByRole('button').textContent).toBe('product 6')
    fireEvent.click(screen.getByRole('button'))
    // The computed's inputs did not change, so it still holds 6 until a signal does.
    act(() => {
      base.value = 4
    })
    expect(screen.getByRole('button').textContent).toBe('product 40')
  })

  it('useSignalEffect runs while mounted and cleans up on unmount', () => {
    const title = signal('a')
    const log: string[] = []
    function Title() {
      useSignalEffect(() => {
        const value = title.value
        log.push(`set ${value}`)
        return () => log.push(`clear ${value}`)
      })
      return null
    }
    const { unmount } = render(<Title />)
    act(() => {
      title.value = 'b'
    })
    unmount()
    act(() => {
      title.value = 'c'
    })
    expect(log).toEqual(['set a', 'clear a', 'set b', 'clear b'])
  })
})
