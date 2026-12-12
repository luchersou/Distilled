import { beforeEach, describe, expect, test } from 'vitest'
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from '../src/react/index.ts'
import { DiscreteEventPriority, flushSync, setCurrentUpdatePriority } from '../src/reconciler/index.ts'
import { NoLane } from '../src/reconciler/lanes.ts'
import { createRoot, type TestInstance, type TestRoot } from '../src/renderers/test-renderer.ts'
import { act, flushMicrotasks, installMockScheduler } from '../src/scheduler/mock.ts'

const scheduler = installMockScheduler()

let root: TestRoot
let log: string[]
let errors: unknown[]
beforeEach(() => {
  log = []
  errors = []
  root = createRoot({ onUncaughtError: (error) => errors.push(error) })
})

async function render(element: ReactNode): Promise<void> {
  await act(() => root.render(element))
}

describe('useState', () => {
  let setCount: (action: number | ((n: number) => number)) => void
  function Counter() {
    const [count, set] = useState(0)
    setCount = set
    log.push(`render ${count}`)
    return <p>{count}</p>
  }

  test('updates in the same tick are batched into one render', async () => {
    await render(<Counter />)
    await act(() => {
      setCount(1)
      setCount(2)
      setCount(3)
    })
    expect(log).toEqual(['render 0', 'render 3'])
  })

  test('functional updates see the previous update’s result', async () => {
    await render(<Counter />)
    await act(() => {
      setCount((n) => n + 1)
      setCount((n) => n + 1)
      setCount((n) => n + 1)
    })
    expect(root.toString()).toBe('<p>3</p>')
  })

  test('a default update renders in a scheduler task; a discrete one (a click) in a microtask', async () => {
    await render(<Counter />)
    setCount(1) // outside any event: DefaultLane
    await flushMicrotasks()
    expect(root.toString()).toBe('<p>0</p>') // the microtask only scheduled a task
    scheduler.runSlice()
    expect(root.toString()).toBe('<p>1</p>')

    setCurrentUpdatePriority(DiscreteEventPriority) // what react-dom does around a click handler
    setCount(2)
    setCurrentUpdatePriority(NoLane)
    expect(root.toString()).toBe('<p>1</p>') // still batched...
    await flushMicrotasks()
    expect(root.toString()).toBe('<p>2</p>') // ...but rendered before the next event
  })

  test('setting the same value schedules nothing (eager bailout): the component does not even run', async () => {
    await render(<Counter />)
    await act(() => setCount(0))
    expect(log).toEqual(['render 0'])
  })

  test('a state that comes back to its value: the component runs, but its children are not re-rendered', async () => {
    const Child = () => {
      log.push('child')
      return null
    }
    let set!: (n: number) => void
    function Parent() {
      const [n, setN] = useState(0)
      set = setN
      log.push(`parent ${n}`)
      return <Child />
    }
    await render(<Parent />)
    await act(() => {
      set(1)
      set(0) // the fiber already has a pending update: no eager check
    })
    expect(log).toEqual(['parent 0', 'child', 'parent 0'])
  })

  test('an update re-renders its component and below, not its parent or siblings', async () => {
    const Leaf = ({ name }: { name: string }) => {
      log.push(name)
      return <i>{name}</i>
    }
    function Stateful() {
      const [n, set] = useState(0)
      setCount = set
      log.push(`stateful ${n}`)
      return <Leaf name={`leaf ${n}`} />
    }
    function App() {
      log.push('app')
      return (
        <div>
          <Stateful />
          <Leaf name="sibling" />
        </div>
      )
    }
    await render(<App />)
    log = []
    await act(() => setCount(1))
    expect(log).toEqual(['stateful 1', 'leaf 1'])
  })

  test('lazy initial state runs once', async () => {
    let calls = 0
    function Lazy() {
      const [value, set] = useState(() => {
        calls++
        return 'init'
      })
      setCount = set as any
      return <p>{value}</p>
    }
    await render(<Lazy />)
    await act(() => setCount(1))
    expect(calls).toBe(1)
  })

  test('setState after unmount does nothing', async () => {
    await render(<Counter />)
    root.unmount()
    await act(() => setCount(5))
    expect(root.toString()).toBe('')
    expect(errors).toEqual([])
  })
})

describe('useReducer', () => {
  test('reducer and init', async () => {
    let dispatch!: (action: 'inc' | 'reset') => void
    function Counter({ start }: { start: number }) {
      const [state, d] = useReducer(
        (s: { n: number }, action: 'inc' | 'reset') => (action === 'inc' ? { n: s.n + 1 } : { n: 0 }),
        start,
        (n) => ({ n }),
      )
      dispatch = d
      return <p>{state.n}</p>
    }
    await render(<Counter start={10} />)
    await act(() => {
      dispatch('inc')
      dispatch('inc')
    })
    expect(root.toString()).toBe('<p>12</p>')
    await act(() => dispatch('reset'))
    expect(root.toString()).toBe('<p>0</p>')
  })
})

describe('render-phase updates', () => {
  test('setState during render re-runs the component right away, before anything commits', async () => {
    let renders = 0
    function Derived({ value }: { value: number }) {
      const [prev, setPrev] = useState(value)
      const [changes, setChanges] = useState(0)
      if (value !== prev) {
        setPrev(value)
        setChanges(changes + 1)
      }
      renders++
      return <p>{changes}</p>
    }
    await render(<Derived value={1} />)
    await render(<Derived value={2} />)
    expect(root.toString()).toBe('<p>1</p>')
    expect(renders).toBe(3)
  })

  test('an unconditional setState during render is an infinite loop', async () => {
    function Loop() {
      const [n, setN] = useState(0)
      setN(n + 1)
      return null
    }
    await render(<Loop />)
    expect(String(errors[0])).toContain('Too many re-renders')
  })
})

describe('the rules of hooks', () => {
  test('hooks are found by call order: a conditional hook breaks the list', async () => {
    function Conditional({ extra }: { extra: boolean }) {
      useState(0)
      if (extra) useState(1)
      return null
    }
    await render(<Conditional extra={false} />)
    await render(<Conditional extra={true} />)
    expect(String(errors[0])).toContain('Rendered more hooks than during the previous render')
    await render(<Conditional extra={true} />)
    await render(<Conditional extra={false} />)
    expect(String(errors[1])).toContain('Rendered fewer hooks than expected')
  })
})

describe('effects', () => {
  function Effects({ name, dep, children }: { name: string; dep?: unknown; children?: ReactNode }) {
    useLayoutEffect(() => {
      log.push(`${name} layout`)
      return () => log.push(`${name} layout cleanup`)
    }, [dep])
    useEffect(() => {
      log.push(`${name} effect`)
      return () => log.push(`${name} effect cleanup`)
    }, [dep])
    return <>{children}</>
  }

  test('children before parents; layout effects before passive ones', async () => {
    await render(
      <Effects name="parent">
        <Effects name="child" />
      </Effects>,
    )
    expect(log).toEqual(['child layout', 'parent layout', 'child effect', 'parent effect'])
  })

  test('on a deps change, every cleanup runs before any new effect', async () => {
    await render(
      <Effects name="parent" dep={1}>
        <Effects name="child" dep={1} />
      </Effects>,
    )
    log = []
    await render(
      <Effects name="parent" dep={2}>
        <Effects name="child" dep={2} />
      </Effects>,
    )
    expect(log).toEqual([
      'child layout cleanup',
      'parent layout cleanup',
      'child layout',
      'parent layout',
      'child effect cleanup',
      'parent effect cleanup',
      'child effect',
      'parent effect',
    ])
  })

  test('same deps: nothing runs; no deps array: runs after every render', async () => {
    let renderCount = 0
    function Always({ dep }: { dep: number }) {
      renderCount++
      useEffect(() => void log.push('always'))
      useEffect(() => void log.push('once'), [])
      useEffect(() => void log.push(`dep ${dep}`), [dep])
      return null
    }
    await render(<Always dep={1} />)
    await render(<Always dep={1} />)
    await render(<Always dep={2} />)
    expect(renderCount).toBe(3)
    expect(log).toEqual(['always', 'once', 'dep 1', 'always', 'always', 'dep 2'])
  })

  test('unmounting runs all cleanups', async () => {
    await render(
      <Effects name="parent">
        <Effects name="child" />
      </Effects>,
    )
    log = []
    root.unmount()
    await act()
    expect(log).toEqual(['parent layout cleanup', 'child layout cleanup', 'parent effect cleanup', 'child effect cleanup'])
  })

  test('layout effects run in the commit; passive effects in a later task (after paint)', async () => {
    function Slow() {
      scheduler.advanceTime(10) // the render uses up the slice
      return <Effects name="slow" />
    }
    root.render(<Slow />)
    await flushMicrotasks() // the root schedules its task
    scheduler.runSlice() // render + commit
    expect(root.toString()).toBe('')
    expect(log).toEqual(['slow layout'])
    scheduler.runSlice() // the next task: passive effects
    expect(log).toEqual(['slow layout', 'slow effect'])
  })

  test('after a discrete update (flushSync, a click) passive effects are flushed at the end of the commit', async () => {
    await render(<Effects name="a" dep={1} />)
    log = []
    flushSync(() => root.render(<Effects name="a" dep={2} />))
    expect(log).toEqual(['a layout cleanup', 'a layout', 'a effect cleanup', 'a effect'])
  })

  test('setState in a layout effect re-renders before the commit is over (no flicker)', async () => {
    function Measure() {
      const [width, setWidth] = useState(0)
      useLayoutEffect(() => {
        if (width === 0) setWidth(100)
      }, [width])
      log.push(`render ${width}`)
      return <p>{width}</p>
    }
    root.render(<Measure />)
    await flushMicrotasks()
    scheduler.runSlice() // one slice: render, commit, layout effect, sync re-render, commit
    expect(log).toEqual(['render 0', 'render 100'])
    expect(root.toString()).toBe('<p>100</p>')
  })

  test('an effect that always sets state stops with "Maximum update depth exceeded"', async () => {
    function Runaway() {
      const [n, setN] = useState(0)
      useLayoutEffect(() => setN(n + 1))
      return <p>{n}</p>
    }
    await render(<Runaway />)
    expect(String(errors[0])).toContain('Maximum update depth exceeded')
  })
})

describe('refs', () => {
  test('object refs point at the host node while mounted', async () => {
    const ref = { current: null as TestInstance | null }
    await render(<input ref={ref} />)
    expect(ref.current?.type).toBe('input')
    await render(<input />)
    expect(ref.current).toBe(null)
  })

  test('callback refs are called with the node; a returned cleanup replaces the call with null', async () => {
    await render(<div ref={(node: TestInstance | null) => void log.push(`ref ${node?.type ?? null}`)} />)
    root.unmount()
    expect(log).toEqual(['ref div', 'ref null'])
    log = []
    root = createRoot()
    await render(
      <div
        ref={(node: TestInstance) => {
          log.push(`attach ${node.type}`)
          return () => log.push('cleanup')
        }}
      />,
    )
    root.unmount()
    expect(log).toEqual(['attach div', 'cleanup'])
  })

  test('useRef keeps the same object across renders, and changing it renders nothing', async () => {
    const seen: Array<{ current: number }> = []
    let set!: (n: number) => void
    function Comp() {
      const ref = useRef(0)
      const [, s] = useState(0)
      set = s
      seen.push(ref)
      ref.current++
      return null
    }
    await render(<Comp />)
    await act(() => set(1))
    expect(seen[0]).toBe(seen[1])
    expect(seen[1]!.current).toBe(2)
  })
})

describe('useMemo, useCallback, useId', () => {
  test('useMemo recomputes only when a dep changes; useCallback keeps the function', async () => {
    const callbacks: unknown[] = []
    function Comp({ a, b }: { a: number; b: number }) {
      const sum = useMemo(() => {
        log.push(`compute ${a}`)
        return a * 2
      }, [a])
      callbacks.push(useCallback(() => a, [a]))
      return <p>{sum + b}</p>
    }
    await render(<Comp a={1} b={0} />)
    await render(<Comp a={1} b={1} />)
    await render(<Comp a={2} b={1} />)
    expect(log).toEqual(['compute 1', 'compute 2'])
    expect(callbacks[0]).toBe(callbacks[1])
    expect(callbacks[1]).not.toBe(callbacks[2])
  })

  test('useId is unique per instance and stable across renders', async () => {
    const ids: string[] = []
    function Field() {
      ids.push(useId())
      return null
    }
    await render(
      <>
        <Field />
        <Field />
      </>,
    )
    await render(
      <>
        <Field />
        <Field />
      </>,
    )
    expect(ids[0]).not.toBe(ids[1])
    expect(ids.slice(2)).toEqual(ids.slice(0, 2))
    expect(ids[0]).toMatch(/^_r_[0-9a-v]+_$/)
  })
})

describe('useSyncExternalStore', () => {
  function createStore(initial: number) {
    let value = initial
    const listeners = new Set<() => void>()
    return {
      get: () => value,
      set(next: number) {
        value = next
        listeners.forEach((l) => l())
      },
      subscribe(listener: () => void) {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      listeners,
    }
  }

  test('reads the store, re-renders on change, unsubscribes on unmount', async () => {
    const store = createStore(1)
    function Reader() {
      const value = useSyncExternalStore(store.subscribe, store.get)
      return <p>{value}</p>
    }
    await render(<Reader />)
    expect(root.toString()).toBe('<p>1</p>')
    expect(store.listeners.size).toBe(1)
    await act(() => store.set(2))
    expect(root.toString()).toBe('<p>2</p>')
    root.unmount()
    await act()
    expect(store.listeners.size).toBe(0)
  })

  test('a change between render and subscription is not missed', async () => {
    const store = createStore(1)
    function Reader() {
      const value = useSyncExternalStore(store.subscribe, store.get)
      useLayoutEffect(() => {
        if (store.get() === 1) store.set(2) // changed before the passive subscription exists
      }, [])
      return <p>{value}</p>
    }
    await render(<Reader />)
    expect(root.toString()).toBe('<p>2</p>')
  })
})

describe('errors', () => {
  test('a component that throws clears the root and the error is reported', async () => {
    function Boom(): never {
      throw new Error('boom')
    }
    await render(<p>before</p>)
    await render(
      <div>
        <Boom />
      </div>,
    )
    expect(root.toString()).toBe('')
    expect(String(errors[0])).toContain('boom')
    await render(<p>after</p>) // the root still works
    expect(root.toString()).toBe('<p>after</p>')
  })
})
