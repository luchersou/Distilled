import { beforeEach, describe, expect, test } from 'vitest'
import { startTransition, useState, useSyncExternalStore, useTransition } from '../src/react/index.ts'
import { flushSync } from '../src/reconciler/index.ts'
import { createRoot, type TestRoot } from '../src/renderers/test-renderer.ts'
import { act, flushMicrotasks, installMockScheduler } from '../src/scheduler/mock.ts'

const scheduler = installMockScheduler()

let root: TestRoot
let log: string[]
beforeEach(() => {
  root = createRoot()
  log = []
})

/** A component that takes `ms` of (fake) time to render. */
function Slow({ name, ms = 2 }: { name: string; ms?: number }) {
  log.push(name)
  scheduler.advanceTime(ms)
  return <i>{name}</i>
}

let setQuery: (query: string) => void
function SearchPage() {
  const [query, set] = useState('a')
  setQuery = set
  return (
    <>
      <Slow name={`${query}1`} />
      <Slow name={`${query}2`} />
      <Slow name={`${query}3`} />
      <Slow name={`${query}4`} />
    </>
  )
}

describe('time slicing', () => {
  test('a default update renders in one go, whatever it costs', async () => {
    root.render(<SearchPage />)
    await flushMicrotasks()
    scheduler.runSlice()
    expect(log).toEqual(['a1', 'a2', 'a3', 'a4'])
    expect(root.toString()).toBe('<i>a1</i><i>a2</i><i>a3</i><i>a4</i>')
  })

  test('a transition yields every 5 ms and commits once at the end', async () => {
    await act(() => root.render(<SearchPage />))
    log = []
    startTransition(() => setQuery('b'))
    await flushMicrotasks()

    scheduler.runSlice()
    expect(log).toEqual(['b1', 'b2', 'b3']) // 6 ms: time to yield
    expect(root.toString()).toBe('<i>a1</i><i>a2</i><i>a3</i><i>a4</i>') // nothing committed

    scheduler.runSlice()
    expect(log).toEqual(['b1', 'b2', 'b3', 'b4']) // resumed where it stopped
    expect(root.toString()).toBe('<i>b1</i><i>b2</i><i>b3</i><i>b4</i>')
  })

  test('an urgent update interrupts a transition: the half-built tree is thrown away, then the transition restarts', async () => {
    let setUrgent!: (s: string) => void
    function App() {
      const [urgent, set] = useState('x')
      setUrgent = set
      return (
        <>
          <b>{urgent}</b>
          <SearchPage />
        </>
      )
    }
    await act(() => root.render(<App />))
    log = []
    startTransition(() => setQuery('b'))
    await flushMicrotasks()
    scheduler.runSlice()
    expect(log).toEqual(['b1', 'b2', 'b3'])

    // A click between two slices.
    flushSync(() => setUrgent('y'))
    // Rendered at SyncLane: SearchPage re-renders with its parent, but the
    // transition's update is skipped, so query is still 'a'...
    expect(log).toEqual(['b1', 'b2', 'b3', 'a1', 'a2', 'a3', 'a4'])
    expect(root.toString()).toBe('<b>y</b><i>a1</i><i>a2</i><i>a3</i><i>a4</i>')

    // ...and the transition starts over, on top of the new state.
    await act()
    expect(log).toEqual(['b1', 'b2', 'b3', 'a1', 'a2', 'a3', 'a4', 'b1', 'b2', 'b3', 'b4'])
    expect(root.toString()).toBe('<b>y</b><i>b1</i><i>b2</i><i>b3</i><i>b4</i>')
  })

  test('a default update does not interrupt a transition in progress', async () => {
    let setOther!: (s: string) => void
    function App() {
      const [other, set] = useState('x')
      setOther = set
      return (
        <>
          <b>{other}</b>
          <SearchPage />
        </>
      )
    }
    await act(() => root.render(<App />))
    log = []
    startTransition(() => setQuery('b'))
    await flushMicrotasks()
    scheduler.runSlice()
    setOther('y') // Default lane, outside any event
    await act()
    // The transition finished first (b4), then the default update rendered
    // on top of it. Had it interrupted, we would see a1..a4: the default
    // render skipping the transition's update.
    expect(log).toEqual(['b1', 'b2', 'b3', 'b4', 'b1', 'b2', 'b3', 'b4'])
    expect(root.toString()).toBe('<b>y</b><i>b1</i><i>b2</i><i>b3</i><i>b4</i>')
  })

  test('a starved transition expires and then renders without yielding', async () => {
    await act(() => root.render(<SearchPage />))

    // Control: a fresh transition yields after 5 ms.
    log = []
    startTransition(() => setQuery('b'))
    await flushMicrotasks()
    scheduler.runSlice()
    expect(log).toEqual(['b1', 'b2', 'b3'])
    await act()

    // A transition still pending 6 s after it was scheduled, past its 5 s
    // deadline. Two guards notice, each enough on its own: the root marks
    // the lane expired when it is scheduled again (markStarvedLanesAsExpired),
    // and the scheduler tells the task it timed out. The render no longer yields.
    log = []
    startTransition(() => setQuery('c'))
    await flushMicrotasks()
    scheduler.advanceTime(6000)
    startTransition(() => setQuery('d'))
    await flushMicrotasks()
    scheduler.runSlice()
    expect(log).toEqual(['d1', 'd2', 'd3', 'd4'])
    expect(root.toString()).toBe('<i>d1</i><i>d2</i><i>d3</i><i>d4</i>')
  })
})

describe('lanes and update order', () => {
  test('a skipped update is replayed later, in its original order (rebasing)', async () => {
    let setN!: (action: (n: number) => number) => void
    function Counter() {
      const [n, set] = useState(1)
      setN = set
      log.push(`render ${n}`)
      return <p>{n}</p>
    }
    await act(() => root.render(<Counter />))
    log = []
    startTransition(() => setN((n) => n + 1)) // +1 in a transition lane
    flushSync(() => setN((n) => n * 2)) // ×2, sync: renders first, without the +1
    expect(log).toEqual(['render 2'])
    await act()
    // The transition render replays +1 then ×2 from the base state: (1 + 1) × 2.
    expect(log).toEqual(['render 2', 'render 4'])
  })

  test('useTransition: isPending shows at once, the new state when the transition is done', async () => {
    let start!: (fn: () => void) => void
    let setTab!: (tab: string) => void
    function Tabs() {
      const [isPending, startT] = useTransition()
      const [tab, set] = useState('home')
      start = startT
      setTab = set
      log.push(`${tab}${isPending ? ' (pending)' : ''}`)
      return <p>{tab}</p>
    }
    await act(() => root.render(<Tabs />))
    log = []
    start(() => setTab('settings'))
    await act()
    expect(log).toEqual(['home (pending)', 'settings'])
  })
})

describe('tearing', () => {
  test('a store that changes during a time-sliced render makes React render again, synchronously', async () => {
    let value = 1
    const listeners = new Set<() => void>()
    const store = {
      subscribe: (l: () => void) => (listeners.add(l), () => listeners.delete(l)),
      get: () => value,
    }
    function Reader({ name }: { name: string }) {
      const v = useSyncExternalStore(store.subscribe, store.get)
      log.push(`${name}=${v}`)
      scheduler.advanceTime(3)
      return <i>{v}</i>
    }
    let setShow!: (b: boolean) => void
    function App() {
      const [show, set] = useState(false)
      setShow = set
      return show ? (
        <>
          <Reader name="r1" />
          <Reader name="r2" />
          <Reader name="r3" />
        </>
      ) : null
    }
    await act(() => root.render(<App />))
    startTransition(() => setShow(true))
    await flushMicrotasks()
    scheduler.runSlice()
    expect(log).toEqual(['r1=1', 'r2=1'])
    value = 2 // mutated between slices, without notifying (no subscribers yet)
    scheduler.runSlice()
    // r3 read 2: the tree would mix 1 and 2. Rendered again before committing.
    expect(log).toEqual(['r1=1', 'r2=1', 'r3=2', 'r1=2', 'r2=2', 'r3=2'])
    expect(root.toString()).toBe('<i>2</i><i>2</i><i>2</i>')
  })
})
