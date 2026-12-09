# Preact Signals — conceptual model

A small, readable reimplementation of the core ideas behind
[**Preact Signals**](https://github.com/preactjs/signals), fine-grained
reactive state for JavaScript, in TypeScript. It is meant to be studied,
not used in production: about 670 lines of code (about 1,000 with
comments) that show how the real library works. It covers
`@preact/signals-core` and a React adapter, and follows the original's
algorithm closely. The dependency lists, the version numbers and the flags
are the same, so the original's source reads as a familiar file afterwards.

Original project: **https://github.com/preactjs/signals** (packages `@preact/signals-core` 1.14 and `@preact/signals-react` 3.12)

## Architecture in one picture

```
            write: a.value = 2                                    read: total.value
                   │ PUSH (cheap, eager)                                 │ PULL (lazy)
                   ▼                                                     ▼
 signal a ──notify──► computed b ──notify──► effect E          needsToRecompute(target):
   _version++         flags |= OUTDATED       flags |= NOTIFIED    for each source, in read order:
                      (nothing computed)      queued for the       version changed? refresh it,
                                              end of the batch      then compare again
                   │                                                     │
                   ▼                                                     ▼
        endBatch: for each queued effect ── needsToRecompute? ──► run it   (or skip it:
                                                                           b recomputed
 the graph: one Node per edge, in two doubly-linked lists at once          to an equal value)

   target._sources   E: [E←total] ◄──► [E←showDetails]       (what it read, in order)
   source._targets   total: [E←total] ◄──► [banner←total]    (whom to notify)
   node._version     the source version the target last saw
```

Writes only **mark**: a signal bumps its version and tells its targets "you
may be stale". Computeds pass the mark on and compute nothing. Effects queue
themselves. At the end of the batch, each queued effect **pulls**. It walks
its sources in the order it read them, refreshing each computed, and compares
version numbers. A computed that recomputes to an equal value keeps its
version, so the change stops there. That is why a diamond (`a → b, c → d`)
computes `d` once and never sees a mix of old and new values.

| Concept | Where |
| --- | --- |
| **The graph**: edges in two linked lists, `addDependency`, reusing edges across runs, dropping unused ones, `needsToRecompute`, `untracked` | [src/core/graph.ts](src/core/graph.ts) |
| Batching: marks first, effects at the end, nested batches, values changed and changed back | [src/core/batch.ts](src/core/batch.ts) |
| `Signal`: value, version, targets, `watched` / `unwatched`, `peek`, `subscribe` | [src/core/signal.ts](src/core/signal.ts) |
| **`Computed`**: lazy, cached in four steps, errors as values, subscribing upstream only while observed | [src/core/computed.ts](src/core/computed.ts) |
| `Effect`: run, cleanup, dispose, a tracking scope adapters can open and close | [src/core/effect.ts](src/core/effect.ts) |
| `action`, `createModel` (effects owned by a model) | [src/core/model.ts](src/core/model.ts) |
| **The React adapter**: a render as the body of an effect, `useSyncExternalStore`, signals as JSX children, hooks | [src/react/index.ts](src/react/index.ts) |

## Getting started

Requires **Node.js 22.18+**, so that `.ts` files run directly. The core has
no dependencies; React is a peer dependency, used only by the adapter.

```bash
npm install
npm test            # core semantics, the React adapter (jsdom), type tests
npm run typecheck   # tsc --noEmit
npm run example     # a shopping cart in Node that logs every computation and prints the graph
```

The example shows each rule in turn:
- defining computeds runs nothing;
- after a write, each computed runs once and each effect once;
- an effect whose computed came out equal does not rerun;
- a batch runs effects once;
- an effect starts and stops reading a signal as its branches change, and the printed graph follows;
- disposing the effects leaves the signals with no listeners.

## API

### Core

```ts
import { signal, computed, effect, batch } from './src/core/index.ts'

const count = signal(0)
const double = computed(() => count.value * 2)
const dispose = effect(() => {
  console.log(double.value)
  return () => console.log('cleanup')
})
batch(() => {
  count.value = 1
  count.value = 2
}) // logs 'cleanup', then 4, once
dispose()
```

| Member | Description |
| --- | --- |
| `signal(value, { name, watched, unwatched })` | `.value` reads (and subscribes, inside a computed or effect) and writes. A write with an equal value (`===`) changes nothing. `.peek()` reads without subscribing. `.subscribe(fn)` is an effect. `watched` / `unwatched` run when the first subscriber arrives and the last one leaves. |
| `computed(fn)` | Read-only. Runs on first read, then only when an input really changed. A thrown error is cached and rethrown. Reading itself, directly or not, throws `Cycle detected`. |
| `effect(fn)` | Runs now and after every change to what it read. `fn` may return a cleanup. `this` is the effect (for `this.dispose()`). Returns a dispose function that also works with `using`. |
| `batch(fn)` | Effects run once, after the outermost batch. Reads inside see new values. Returns `fn`'s result. |
| `untracked(fn)` | Reads inside subscribe to nothing. |
| `action(fn)` | `fn` as a batch whose reads are untracked. |
| `createModel(factory)` | `new Model(...args)`: methods become actions. Effects created by the factory, nested models' included, are disposed with `model[Symbol.dispose]()`. |

### React

```tsx
import { signal, useSignals, useSignal, useComputed } from './src/react/index.ts'

const count = signal(0)

function Counter() {
  useSignals() // the original's Babel/SWC transform inserts this for you
  const step = useSignal(1)
  return <button onClick={() => (count.value += step.value)}>{count.value}</button>
}

function Fast() {
  return <p>Count: {count}</p> // passes the signal itself: only this text re-renders
}
```

| Member | Description |
| --- | --- |
| `useSignals()` | The component re-renders when a signal it read during render changes. Tracking ends when the next component starts, after the commit, or on the next microtask. With `using _ = useSignals()` it ends at the end of the block. |
| `{signal}` as a child | The signal renders as its own small component, so a change updates that text without re-rendering the parent. |
| `useSignal(value)`, `useComputed(fn)`, `useSignalEffect(fn)` | A signal, computed or effect owned by the component. `useComputed` and `useSignalEffect` always run the latest closure. |

### Behaviors that match Preact Signals

- **No glitches:** in a diamond, the bottom computed and its effects see a
  consistent state and run once per change.
- **Cut-off:** a computed whose result is `===` to the previous one keeps
  its version. Nothing that depends only on it reruns.
- **Laziness:** an unread computed never runs. An unobserved computed keeps
  no subscriptions upstream and can be garbage collected. It catches up by
  comparing versions when it is read.
- **Dynamic dependencies:** each run records what it read. Sources no
  longer read are unsubscribed. The list is kept in read order, so the
  pull checks the cheapest early sources first.
- **Effects:** all writes made inside an effect form one batch. Queued
  effects run newest first. A failing effect does not stop the others; the
  first error is rethrown after all of them ran. An effect that keeps
  re-triggering itself stops with `Cycle detected` after 100 rounds.
- **Batches:** a signal changed and changed back inside a batch reruns
  nothing, but its version still moves forward, since versions never go back.

## What this model leaves out

This model covers only the core of Preact Signals. It does not include:

- `asyncComputed` (experimental) and `useAsyncComputed`, `useModel`
- the Preact adapter, which hooks into Preact's internals to update a text
  node or a DOM property **directly**, without rendering at all. React
  offers no such hook, so the React adapter re-renders.
- the Babel and SWC transforms (`@preact/signals-react-transform`) that
  insert `useSignals()` with try/finally into every component, and the
  managed and unmanaged tracking modes that let hooks and components nest
- signals as JSX props (`<input value={signal} />`), and `Show` / `For`
  from the utils packages
- the devtools, debug package and ESLint plugin, server rendering (where
  the original uses an inert store), and the ES5-prototype style the
  original uses to keep its bundle small

## Tests

| File | What it proves |
| --- | --- |
| [test/core.test.ts](test/core.test.ts) | Versions move only on real changes, conversions, `subscribe`, `watched` / `unwatched`; computeds lazy, cached, skipping checks via `globalVersion`, glitch-free diamonds, cut-off on equal values, dynamic dependencies (edges dropped, reused and reordered), subscribing upstream only while observed, cached errors, cycles, read-only, `peek`; effects with cleanup, `using`, self-disposal, batched writes, `untracked`, self-triggering loops, error isolation, disposal on a failing first run; nested batches, reads inside batches, reverted values; actions, models, nested models, failing factories |
| [test/react.test.tsx](test/react.test.tsx) | Re-rendering on change, only the readers, a child's reads not attributed to its parent, one render per batch, no render when a computed keeps its value, unsubscribing on unmount, StrictMode, `using`, signals and computeds as children updating without the parent, `useSignal` per instance, `useComputed` with the latest closure, `useSignalEffect` lifetime |
| [test/types.test-d.ts](test/types.test-d.ts) | Signal inference, `signal<T>()` including `undefined`, read-only computeds, disposable dispose functions, model validation |
