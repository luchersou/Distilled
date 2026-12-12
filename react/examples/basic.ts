/**
 * A todo list, rendered by the model in Node: run with `npm run example`.
 *
 * The test renderer records every operation the commit performs on the
 * "screen", components log when they render, and a mock scheduler with a
 * manual clock lets us watch a transition render in 5 ms slices and get
 * interrupted. Plain `createElement` (as `h`) instead of JSX, so Node runs
 * this file directly.
 */
import {
  createElement as h,
  memo,
  startTransition,
  useEffect,
  useLayoutEffect,
  useState,
  type ReactNode,
} from '../src/react/index.ts'
import { flushSync, type Fiber } from '../src/reconciler/index.ts'
import { createRoot } from '../src/renderers/test-renderer.ts'
import { act, flushMicrotasks, installMockScheduler } from '../src/scheduler/mock.ts'

const scheduler = installMockScheduler()
const log = (message: string) => console.log(`  ${message}`)

// ── The app ─────────────────────────────────────────────────────────────────
interface Todo {
  id: number
  text: string
}

let setTodos!: (update: (todos: Todo[]) => Todo[]) => void
let setQuery!: (query: string) => void
let setTitle!: (title: string) => void

/** Each row "takes" 2 ms to render, to make time slicing visible. */
const Row = memo(function Row({ todo, query }: { todo: Todo; query: string }) {
  log(`· Row ${todo.text}`)
  scheduler.advanceTime(2)
  const match = query !== '' && todo.text.includes(query)
  return h('li', { className: match ? 'match' : undefined }, todo.text)
})

const Header = memo(function Header() {
  log('· Header')
  return h('h1', null, 'Todos')
})

function Footer({ count }: { count: number }) {
  log(`· Footer`)
  useLayoutEffect(() => log(`  layout effect: ${count} items (before paint)`), [count])
  useEffect(() => log(`  effect: ${count} items (after paint)`), [count])
  return h('p', null, `${count} items`)
}

function App(): ReactNode {
  const [todos, setT] = useState<Todo[]>([
    { id: 1, text: 'milk' },
    { id: 2, text: 'eggs' },
    { id: 3, text: 'bread' },
  ])
  const [query, setQ] = useState('')
  const [title, setTi] = useState('Groceries')
  setTodos = setT
  setQuery = setQ
  setTitle = setTi
  log(`· App (title "${title}", query "${query}")`)
  return h(
    'main',
    null,
    h(Header, null),
    h('h2', null, title),
    h('ul', null, ...todos.map((todo) => h(Row, { key: todo.id, todo, query }))),
    h(Footer, { count: todos.length }),
  )
}

const root = createRoot()

/** Walks the fibers through child and sibling, like the work loop does. */
function printFibers(fiber: Fiber | null, depth = 0): void {
  const tags: Record<number, string> = { 0: 'Function', 3: 'HostRoot', 5: 'Host', 6: 'Text', 7: 'Fragment', 14: 'Memo' }
  for (let node = fiber; node !== null; node = node.sibling) {
    const type = node.type
    const name =
      typeof type === 'string' ? `<${type}>` : typeof type === 'function' ? type.name : type?.type ? `memo(${type.type.name})` : ''
    const text = node.tag === 6 ? JSON.stringify(node.memoizedProps) : ''
    const key = node.key !== null ? ` key=${node.key}` : ''
    console.log(`    ${'  '.repeat(depth)}${[tags[node.tag], name + text + key].filter(Boolean).join(' ')}`)
    printFibers(node.child, depth + 1)
  }
}

// ── 1. Mount ────────────────────────────────────────────────────────────────
console.log('--- 1. mount: the tree is built off-screen and inserted once ---')
await act(() => root.render(h(App, null)))
log(`screen: ${root}`)
log(`host operations: ${JSON.stringify(root.takeLog())}`)
console.log('  the fiber tree (child ↓, sibling →):')
printFibers(root._internalRoot.current)

// ── 2. An update renders only what changed ───────────────────────────────────
console.log('\n--- 2. setTitle: App re-renders; memo(Header) and the rows bail out ---')
await act(() => setTitle('Shopping'))
log(`host operations: ${JSON.stringify(root.takeLog())}`)

// ── 3. Keys ─────────────────────────────────────────────────────────────────
console.log('\n--- 3. moving the first row to the end: one DOM move, no row renders ---')
await act(() => setTodos(([first, ...rest]) => [...rest, first!]))
log(`host operations: ${JSON.stringify(root.takeLog())}`)

// ── 4. Batching ─────────────────────────────────────────────────────────────
console.log('\n--- 4. three updates in one tick: one render, one commit ---')
await act(() => {
  setTitle('A')
  setTitle('B')
  setTodos((todos) => [...todos, { id: 4, text: 'jam' }])
})
log(`host operations: ${JSON.stringify(root.takeLog())}`)

// ── 5. A transition, sliced and interrupted ──────────────────────────────────
console.log('\n--- 5. a transition renders in 5 ms slices; a click interrupts it ---')
startTransition(() => setQuery('e'))
await flushMicrotasks()
log('[slice 1]')
scheduler.runSlice()
log(`yielded. screen unchanged: ${root}`)
log('[a click: flushSync(setTitle("Urgent"))]')
flushSync(() => setTitle('Urgent'))
log(`committed at SyncLane, without the transition's update: ${root}`)
log(`host operations: ${JSON.stringify(root.takeLog())}`)
log('[the transition starts over]')
await act()
log(`screen: ${root}`)
log(`host operations: ${JSON.stringify(root.takeLog())}`)

// ── 6. Unmount ──────────────────────────────────────────────────────────────
console.log('\n--- 6. unmount ---')
root.unmount()
log(`host operations: ${JSON.stringify(root.takeLog())}`)
