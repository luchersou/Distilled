# React — conceptual model

A small, readable reimplementation of the core ideas behind
[**React**](https://github.com/facebook/react), in TypeScript. It is meant
to be studied, not used in production: about 3,200 lines of code (about
4,400 with comments) that show how the real library works. It covers the
`react` package (elements, hooks as calls to a dispatcher), the reconciler
(fibers, the interruptible work loop, lanes, child reconciliation with
keys, hooks, context, the commit phases), the scheduler, and two renderers:
a test renderer that logs every host operation, and a minimal react-dom
with event delegation. Names, data structures, constants and algorithms
follow React 19, so the original's source reads as a familiar place
afterwards.

Original project: **https://github.com/facebook/react** (packages `react`, `react-reconciler`, `scheduler`, `react-dom` 19.3)

## Architecture in one picture

```
 setState(x) ─► requestUpdateLane: in startTransition → Transition · in a click → Sync · otherwise Default
     │ the update goes on the hook's queue; the lane on the fiber and on every ancestor's childLanes
     ▼
 ensureRootIsScheduled ─► one microtask for everything this tick  (automatic batching)
     │   SyncLane ─────────► render now, at the end of the microtask
     │   other lanes ──────► one scheduler task per root (min-heap by deadline, 5 ms slices)
     ▼
 RENDER: pure, interruptible                            COMMIT: one go, cannot be interrupted
 ───────────────────────────                            ─────────────────────────────────────
 workInProgress = root                                  mutation: deletions, insertions and moves,
 while (workInProgress && !shouldYield())                         prop and text updates
   beginWork ↓   bail out? (same props, no lanes)       root.current = finishedWork   (the swap)
                 or call the component (hooks list)     layout:   useLayoutEffect, refs
                 and reconcile its children (keys)      passive:  useEffect, in a later task
   completeWork ↑ create host nodes off-screen,
                  bubble flags and lanes                 current tree ◄─ alternate ─► work-in-progress
                                                         (on screen)                 (may be thrown away)
 an urgent update between two slices: the half-built tree is dropped and rendered again later
```

A render never touches the screen. It builds a second tree out of the
alternates of the first, and notes on each fiber what must change. So
React can stop between any two fibers, give the browser its turn, and even
throw the work away when something more urgent comes in. Only the commit
mutates the host, and it does so in one go, guided by the flags.

| Concept | Where |
| --- | --- |
| Elements: `jsx`, `createElement`, `$$typeof`, `key` out of props, `ref` as a prop | [src/react/element.ts](src/react/element.ts) |
| **The dispatcher**: `react` knows no renderer; hooks call `ReactSharedInternals.H` | [src/react/shared-internals.ts](src/react/shared-internals.ts), [src/react/hooks.ts](src/react/hooks.ts) |
| `createContext` (the context is the provider), `memo`, `startTransition` | [src/react/context.ts](src/react/context.ts) |
| The scheduler: deadlines from priorities, 5 ms slices, continuations | [src/scheduler/index.ts](src/scheduler/index.ts), [src/scheduler/min-heap.ts](src/scheduler/min-heap.ts) |
| A mock clock and `act()`, for deterministic tests | [src/scheduler/mock.ts](src/scheduler/mock.ts) |
| **Lanes**: priorities as bits, which lanes to render next, starvation | [src/reconciler/lanes.ts](src/reconciler/lanes.ts) |
| **Fibers**: the tree, double buffering, flags, the FiberRoot, the root's update queue | [src/reconciler/fiber.ts](src/reconciler/fiber.ts) |
| **Child reconciliation**: two passes, keys, `lastPlacedIndex` and moves | [src/reconciler/child-fiber.ts](src/reconciler/child-fiber.ts) |
| **Hooks**: the list by call order, update queues with lanes and rebasing, eager state, effects, `useTransition`, `useSyncExternalStore` | [src/reconciler/hooks.ts](src/reconciler/hooks.ts) |
| Context: the value stack, dependencies, propagation through bailouts | [src/reconciler/context.ts](src/reconciler/context.ts) |
| `beginWork`: bailouts, function components, the host root, providers, memo | [src/reconciler/begin-work.ts](src/reconciler/begin-work.ts) |
| `completeWork`: host nodes built off-screen, flags and lanes bubbled | [src/reconciler/complete-work.ts](src/reconciler/complete-work.ts) |
| The commit: mutation, layout, passive; finding the host sibling; refs | [src/reconciler/commit-work.ts](src/reconciler/commit-work.ts) |
| **The work loop**: sync and concurrent loops, interruption, errors, `flushSync` | [src/reconciler/work-loop.ts](src/reconciler/work-loop.ts) |
| The root scheduler: the microtask, one task per root, sync work | [src/reconciler/root-scheduler.ts](src/reconciler/root-scheduler.ts) |
| The host config: what a renderer provides | [src/reconciler/host-config.ts](src/reconciler/host-config.ts) |
| The test renderer: plain objects and a log of host operations | [src/renderers/test-renderer.ts](src/renderers/test-renderer.ts) |
| A minimal react-dom: props to attributes, event delegation, priorities, controlled inputs | [src/renderers/dom.ts](src/renderers/dom.ts) |

## Getting started

Requires **Node.js 22.18+**, so that `.ts` files run directly. The model
has no dependencies. JSX in the tests compiles to the model's own runtime
(`jsxImportSource` is `#react`, mapped to
[src/react/jsx-runtime.ts](src/react/jsx-runtime.ts) in package.json).

```bash
npm install
npm test            # elements, scheduler, reconciliation, hooks, context, concurrency, the DOM (jsdom)
npm run typecheck   # tsc --noEmit
npm run example     # a todo list in Node, with every render and host operation printed
```

The example shows each idea in turn:
- a mount builds the whole tree off-screen and inserts it with one operation; the fiber tree is printed;
- a state update re-renders its component, while `memo` children bail out;
- moving a keyed row is one DOM move, and no row re-renders;
- three updates in one tick make one render and one commit;
- a transition renders in 5 ms slices; a click interrupts it, commits first, and the transition starts over.

## API

### The `react` package

```tsx
import { useState, useEffect, startTransition } from './src/react/index.ts'
import { createRoot } from './src/renderers/dom.ts'

function Counter() {
  const [count, setCount] = useState(0)
  useEffect(() => {
    document.title = `${count} clicks`
  }, [count])
  return <button onClick={() => setCount((c) => c + 1)}>{count}</button>
}

createRoot(document.getElementById('app')!).render(<Counter />)
```

| Member | Description |
| --- | --- |
| `jsx`, `createElement(type, props, ...children)`, `Fragment`, `isValidElement` | Elements. `key` is taken out of props; `ref` is a prop (React 19). |
| `useState`, `useReducer` | State on the fiber. Updates are queued and batched; a `setState` to the current value renders nothing. |
| `useEffect`, `useLayoutEffect` | Run after the commit: layout effects before the browser paints, passive ones in a later task (or at once after a discrete update). Cleanups run before the next run and on unmount. |
| `useMemo`, `useCallback`, `useRef`, `useId` | Values kept on the fiber, recomputed when a dependency changes (`Object.is`). |
| `createContext(default)`, `useContext` | `<Ctx value={v}>` (or `Ctx.Provider`) provides; readers re-render when the value changes, even below a `memo`. |
| `memo(Component, compare?)` | Skips rendering on shallowly equal props. |
| `startTransition(fn)`, `useTransition()` | Updates in `fn` get a transition lane: rendered in slices and interrupted by anything more urgent. `useTransition` adds `isPending`. |
| `useSyncExternalStore(subscribe, getSnapshot)` | Reads an external store; store changes render at SyncLane; a time-sliced render that saw the store change renders again synchronously (no tearing). |

### Renderers

| Member | Description |
| --- | --- |
| `createRoot(container, { onUncaughtError })` from [dom.ts](src/renderers/dom.ts) | `root.render(element)` schedules a Default update; `root.unmount()` is synchronous. Listens to events on the container. |
| `createRoot({ onUncaughtError })` from [test-renderer.ts](src/renderers/test-renderer.ts) | The same root, rendering into plain objects. `toString()`, `toJSON()`, `find(predicate)`, `takeLog()` (the host operations since the last call). |
| `flushSync(fn)` | Runs `fn` at discrete priority and renders before returning. |

### Testing helpers

| Member | Description |
| --- | --- |
| `installMockScheduler()` | Replaces the scheduler's clock and macrotasks: `advanceTime(ms)` (a component calling it "takes" that long), `runSlice()` (one 5 ms slice), `hasPendingWork()`. |
| `act(fn?)`, `flushMicrotasks()` | `act` runs `fn`, then microtasks and slices until nothing is left. |

### Behaviors that match React

- **Batching:** every update in the same tick, from any source (events,
  timers, promises), renders once, from one microtask.
- **Priorities:** an update in a click gets SyncLane and renders at the end
  of the microtask; outside events, DefaultLane, in a scheduler task; in
  `startTransition`, a transition lane. Updates in layout effects are
  sync, so their result is committed before the browser paints.
- **Time slicing:** only transitions yield (every 5 ms). Sync and default
  renders run to the end. A default update does not interrupt a
  transition; a sync one does, and the transition restarts from scratch.
- **Rebasing:** an update skipped by a render (wrong lane) is kept along
  with every later update, and replayed in its original order, so
  `+1` (transition) then `×2` (sync) shows `2`, then `4`.
- **Starvation:** a lane pending for longer than its deadline (5 s for
  transitions) expires and renders without yielding.
- **Bailouts:** a fiber with the same props object and no update in the
  render's lanes is skipped, with its whole subtree if `childLanes` is
  empty too. A component whose state came out equal does not re-render its
  children. `setState(sameValue)` with nothing else pending schedules
  nothing (eager state).
- **Keys:** same key and type reuses the fiber (state and host node);
  anything else remounts. Moves are detected with `lastPlacedIndex`:
  moving an item right costs one operation, moving the last item to the
  front moves the others.
- **Effects:** children before parents; all cleanups before any new
  effect; layout before passive. Callback refs may return a cleanup.
- **Errors:** a component that throws while rendering clears the root (no
  error boundaries in this model) and the error goes to `onUncaughtError`.
  `Too many re-renders` after 25 render-phase loops, `Maximum update depth
  exceeded` after 50 nested sync commits, and the hook-count errors use
  the original's messages.
- **Events (DOM):** one listener per event type on the root container;
  capture then bubble through the fibers' current props; `onChange` on
  every keystroke for text fields; controlled inputs keep their `value`.

## What this model leaves out

This model covers only the core of React. It does not include:

- class components, and with them error boundaries (`getDerivedStateFromError`)
- Suspense, `use`, `lazy`, `Activity` (offscreen), `useDeferredValue`,
  `useOptimistic`, `useActionState`, form actions and async transitions
- server rendering, hydration, server components, portals, `StrictMode`
  double rendering, the profiler, DevTools hooks and every development
  warning
- lane entanglement, hydration/retry/offscreen/deferred lanes, and the
  scheduler's delayed tasks
- `SimpleMemoComponent` (the original renders a plain memo'd function
  without a second fiber) and lazy context propagation (the original
  walks for consumers at the first bailout, not at the provider)
- in react-dom: SVG and namespaces, `dangerouslySetInnerHTML`, the
  synthetic event plugin system (here a table), most special cases of
  form elements, resources (stylesheets, scripts) and view transitions
- the React Compiler, which memoizes components automatically

## Tests

| File | What it proves |
| --- | --- |
| [test/element.test.tsx](test/element.test.tsx) | Elements as plain objects, `$$typeof` against JSON injection, `key` and `ref` handling, `createElement` children, context and memo objects, hooks outside a render |
| [test/scheduler.test.ts](test/scheduler.test.ts) | The heap order, priorities as deadlines, an old Normal task overtaking a new UserBlocking one, yielding after 5 ms, continuations keeping their place, cancellation, expired tasks |
| [test/reconcile.test.tsx](test/reconcile.test.tsx) | One insertion for a new tree; the exact host operations for updates, type changes, appends, prepends, deletions, moves (right, left, swap), mixed changes, components between host nodes; empty children, fragments, nested arrays, invalid children; state following keys, remounts on key or parent type change |
| [test/hooks.test.tsx](test/hooks.test.tsx) | Batching, functional updates, default vs. discrete scheduling, eager bailout, bailout after render, re-rendering only the updated path, lazy state, updates after unmount, `useReducer`, render-phase updates and their limit, hook-count errors, effect order (mount, update, unmount, layout vs. passive, flush after discrete updates, sync re-render from a layout effect, update depth), object and callback refs with cleanup, `useRef`, `useMemo`, `useCallback`, `useId`, `useSyncExternalStore`, errors clearing the root |
| [test/context.test.tsx](test/context.test.tsx) | Nearest provider and default, propagation through a bailed-out memo, no re-render for an equal value, the value stack restored; `memo` with shallow and custom compare, its own state |
| [test/concurrent.test.tsx](test/concurrent.test.tsx) | Default renders in one go, transitions in slices with one commit, interruption by a sync update and restart, default updates not interrupting transitions, starvation, rebasing (`+1` then `×2`), `useTransition`'s pending state, tearing detection with a sync re-render |
| [test/dom.test.tsx](test/dom.test.tsx) | Attributes, properties and styles diffed, container cleared, refs to DOM nodes, clicks rendering in a microtask, capture and bubble order, `stopPropagation`, handlers read from the latest props, `onChange` per keystroke, controlled inputs, checkboxes |
