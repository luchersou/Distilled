# TanStack Query — conceptual model

A small, readable reimplementation of the core ideas behind
[**TanStack Query**](https://github.com/TanStack/query) (formerly React
Query), the library for fetching, caching and updating server state. It is
meant to be studied, not used in production. It has about 1,500 lines of
code (about 2,000 with comments) and covers the framework-agnostic core and a React
adapter.

Original project: **https://github.com/TanStack/query**

## Architecture in one picture

```
 React component                         (src/react: ~100 lines of glue)
   useQuery(options) ──useSyncExternalStore──┐
                                             ▼
 QueryObserver  — one per component: options, derived result, timers
   │  decides *when* to fetch: mount · key change · focus · reconnect · interval
   │  notifies its listener only if the result changed (shallow compare)
   ▼
 Query  — one per key, shared: state machine (reducer), dedup, gc timer
   │  status:      pending → success | error        "is there data?"
   │  fetchStatus: idle → fetching ⇄ paused → idle  "is a request running?"
   ▼
 Retryer — one per fetch: retries with backoff, AbortSignal, pauses offline
   ▲
 QueryCache — Map<hash(key), Query>, filters    QueryClient — the imperative API
 focusManager / onlineManager → client.mount() → every query decides whether to refetch
```

| Concept | Where |
| --- | --- |
| Shared types (`QueryKey`, options, state, result union, `DataTag`) | [src/core/types.ts](src/core/types.ts) |
| Key hashing, partial key matching, structural sharing | [src/core/utils.ts](src/core/utils.ts) |
| Retries, backoff, cancellation, offline pausing | [src/core/retryer.ts](src/core/retryer.ts) |
| Garbage collection (`gcTime`) | [src/core/removable.ts](src/core/removable.ts) |
| Query: reducer, deduplicated `fetch`, staleness | [src/core/query.ts](src/core/query.ts) |
| QueryCache: one Query per key, filters | [src/core/query-cache.ts](src/core/query-cache.ts) |
| QueryObserver: derived result, refetch triggers, `select` | [src/core/query-observer.ts](src/core/query-observer.ts) |
| QueryClient and `queryOptions` | [src/core/query-client.ts](src/core/query-client.ts) |
| Mutation lifecycle and MutationCache | [src/core/mutation.ts](src/core/mutation.ts) |
| MutationObserver | [src/core/mutation-observer.ts](src/core/mutation-observer.ts) |
| Subscriptions, batching, focus and online events | [src/core/subscribable.ts](src/core/subscribable.ts), [src/core/notify-manager.ts](src/core/notify-manager.ts), [src/core/focus-manager.ts](src/core/focus-manager.ts), [src/core/online-manager.ts](src/core/online-manager.ts) |
| React adapter | [src/react/](src/react/) |

## Getting started

Requires **Node.js 22.18+**, so that `.ts` files run directly. There are no
runtime dependencies; React is a peer dependency, used only by the adapter.

```bash
npm install
npm test          # core tests (fake timers) + React tests (jsdom) + type tests
npm run typecheck # tsc --noEmit
npm run example   # the core without React, in Node
```

```tsx
import { QueryClient, QueryClientProvider, useMutation, useQuery, useQueryClient } from './src/index.ts'

const client = new QueryClient()

function Todos() {
  const queryClient = useQueryClient()
  const { data, isLoading, isError, error } = useQuery({
    queryKey: ['todos'],
    queryFn: ({ signal }) => fetch('/api/todos', { signal }).then((r) => r.json() as Promise<Todo[]>),
    staleTime: 10_000,
  })
  const addTodo = useMutation({
    mutationFn: (title: string) => fetch('/api/todos', { method: 'POST', body: title }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['todos'] }),
  })

  if (isLoading) return <p>Loading…</p>
  if (isError) return <p>{error.message}</p>
  return (
    <>
      <ul>{data?.map((todo) => <li key={todo.id}>{todo.title}</li>)}</ul>
      <button onClick={() => addTodo.mutate('New todo')} disabled={addTodo.isPending}>Add</button>
    </>
  )
}

const app = <QueryClientProvider client={client}><Todos /></QueryClientProvider>
```

## The key ideas

1. **One Query per key, shared by every consumer.** A key is hashed
   (`hashKey` sorts object keys, so `{ a, b }` and `{ b, a }` are the same
   key) and `QueryCache.build` is "get or create". Ten components with
   `['todos']` observe one Query, and while it is fetching, every other
   `fetch()` returns the same promise. That is deduplication.
2. **Two independent statuses.** `status` answers "do we have data?" and
   `fetchStatus` answers "is a request running?". A list that is refreshing
   in the background is `success` + `fetching`, so it keeps showing data.
   Going offline mid-fetch gives `fetchStatus: 'paused'`. All transitions go
   through one reducer.
3. **Staleness drives refetching.** Data is fresh for `staleTime` ms (0 by
   default) and stale after that. Stale data is still shown, but it gets
   refetched when a component mounts, when the window regains focus or when
   the network comes back. `invalidateQueries` marks data stale no matter
   its age.
4. **Observers derive, queries store.** The Query keeps raw state. Each
   QueryObserver turns it into a result for its own options (`select`,
   `enabled`, `staleTime`) and notifies only when that result changed.
   `replaceEqualDeep` keeps references of unchanged data across refetches,
   so React can skip re-rendering.
5. **Garbage collection, not unmount = delete.** When the last observer
   leaves, a `gcTime` timer (5 min) starts. Coming back within that time
   shows the cached data instantly, while a background refetch updates it.
6. **The framework is a thin layer.** `useQuery` is about 15 lines. It
   creates an observer, subscribes through `useSyncExternalStore`, and
   renders `getOptimisticResult`. That result already reflects the current
   options, so the first render shows `isLoading` instead of an idle flash.

## API

### `new QueryClient(config?)`

| Option | Meaning |
| --- | --- |
| `queryCache`, `mutationCache` | Custom caches (e.g. to subscribe to events). |
| `defaultOptions.queries` / `.mutations` | Defaults applied under every query's or mutation's own options. |

| Method | What it does |
| --- | --- |
| `mount()` / `unmount()` | Start or stop forwarding focus and online events to the caches. `QueryClientProvider` calls these. |
| `getQueryData(key)` | Reads the cache. Typed from a `queryOptions` key. |
| `setQueryData(key, value \| (old) => new)` | Writes the cache. Observers update immediately. |
| `getQueryState(key)` | The raw `QueryState`. |
| `fetchQuery(options)` | Resolves with the data. Uses the cache if it is fresher than `staleTime`. Rejects on error. No retries by default. |
| `prefetchQuery(options)` | Same as `fetchQuery`, but never rejects. |
| `invalidateQueries(filters)` | Marks matches stale and refetches the active ones. |
| `refetchQueries(filters)` | Refetches matches now, cancelling any fetch in flight. |
| `cancelQueries(filters)` | Aborts fetches and reverts the state they changed. |
| `removeQueries(filters)` | Drops matches from the cache. |
| `isFetching(filters)` | The number of matches fetching right now. |
| `clear()` | Empties both caches. |

**Filters** (`QueryFilters`) take these fields:

- `queryKey` is a prefix match: `['todos']` matches `['todos', 1]`. Objects
  match as subsets.
- `exact` matches the whole key only.
- `type` is `'all' | 'active' | 'inactive'`.
- `stale` and `predicate(query)` narrow the matches further.

### Query options

These options belong to the shared Query:

| Option | Default | Meaning |
| --- | --- | --- |
| `queryKey` | required | Array identifying the data. |
| `queryFn({ queryKey, signal })` | — | Returns the data or a promise of it. Pass `signal` to `fetch` to make cancellation real. |
| `retry` | `3` | `boolean`, a count or `(failureCount, error) => boolean`. |
| `retryDelay` | `min(1000·2ⁿ, 30000)` | Milliseconds, or `(failureCount, error) => number`. |
| `gcTime` | 5 min | How long an unused query stays cached. |
| `structuralSharing` | `true` | Reuse unchanged parts of the previous data. |
| `initialData` | — | Seeds the cache as if the query had succeeded. |

These options belong to one observer (one `useQuery` call):

| Option | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | `false` stops automatic fetching. |
| `staleTime` | `0` | How long data counts as fresh, in ms. |
| `refetchOnMount` / `refetchOnWindowFocus` / `refetchOnReconnect` | `true` | `true` refetches when stale, `'always'` even when fresh, `false` never. |
| `refetchInterval` | `false` | Poll every N ms while the window is focused. |
| `select(data)` | — | Derives what the component receives. Memoized and structurally shared. |

### Result (`QueryObserverResult`)

The result fields are:

- `data` and `error`.
- `status`: `'pending' | 'success' | 'error'`.
- `fetchStatus`: `'fetching' | 'paused' | 'idle'`.
- Boolean flags:
  - `isPending`, `isSuccess` and `isError`.
  - `isFetching` and `isPaused`.
  - `isLoading`, which means pending and fetching.
  - `isRefetching`, which means fetching while data exists.
  - `isStale`.
- `dataUpdatedAt`, `failureCount` and `failureReason`.
- `refetch()`, which keeps a stable reference.

The type is a discriminated union. Checking `isSuccess` (or
`status === 'success'`) narrows `data` to `TData`.

### Mutations

`MutationObserver(client, options)` (or `useMutation(options)`) takes these
options:

- `mutationFn(variables)`.
- `onMutate(variables)`: whatever it returns becomes `context`.
- `onSuccess(data, variables, context)`.
- `onError(error, variables, context)`.
- `onSettled(data, error, variables, context)`.
- `retry`, which defaults to `0`.

`mutate(variables, { onSuccess, onError, onSettled })` starts a mutation:

- The observer's callbacks run first, and the call's callbacks run after
  them.
- The call's callbacks run only while the observer is still subscribed.
- If `onSuccess` or `onSettled` returns a promise (for example from
  `invalidateQueries`), the mutation waits for it before it switches to
  `success`.

The result holds the state (`status`, `data`, `error`, `variables`,
`context`, `isPaused`…), the flags `isIdle`, `isPending`, `isSuccess` and
`isError`, and `reset()`.

**Optimistic update recipe:**

1. In `onMutate`, read the current data with `getQueryData`, write the
   expected result with `setQueryData`, and return the previous value.
2. In `onError`, write the previous value back.
3. In `onSettled`, call `invalidateQueries`.

### React

| Export | What it does |
| --- | --- |
| `<QueryClientProvider client>` | Provides the client and mounts it while rendered. |
| `useQueryClient()` | The client from context. Throws if there is none. |
| `useQuery(options)` | `QueryObserverResult`. |
| `useMutation(options)` | The mutation result. `mutate` swallows rejections (use the result's `error`); `mutateAsync` returns the promise. |

### Other exports

| Export | What it does |
| --- | --- |
| `queryOptions(options)` | Identity at runtime. It tags `queryKey` with the data type, so `getQueryData(opts.queryKey)` is typed without annotations. |
| `focusManager` / `onlineManager` | `setEventListener(setup)` plugs in another event source (e.g. React Native). `setFocused` / `setOnline` override the state. |
| `notifyManager` | `batch(fn)`, `batchCalls(fn)` and `setScheduler(fn)`. |
| `hashKey`, `partialMatchKey`, `replaceEqualDeep` | The building blocks above. |

## What this model leaves out

This model covers only the core of TanStack Query. It does not include:

- infinite queries, `useQueries`, suspense and `throwOnError`, and
  placeholder data / `keepPreviousData`
- tracked result properties: the original re-renders only for the fields a
  component reads, while this model compares the whole result shallowly
- `notifyOnChangeProps`, `refetchIntervalInBackground`, `networkMode`
  (`'always'` / `'offlineFirst'`) and `retryOnMount`
- `resetQueries`, `isMutating`, `useIsFetching`, cache-level callbacks and
  mutation scopes
- dehydration / hydration (SSR), persistence and devtools
- adapters other than React

## Tests

| File | What it proves |
| --- | --- |
| [test/utils.test.ts](test/utils.test.ts) | Key hashing ignores object key order, prefix and subset matching, structural sharing keeps unchanged subtrees |
| [test/retryer.test.ts](test/retryer.test.ts) | Backoff timings, retry predicate, cancellation with `abort`, pausing while offline |
| [test/query-client.test.ts](test/query-client.test.ts) | Deduplication, `staleTime` in `fetchQuery`, `setQueryData`, gc with and without observers, invalidation of active vs. inactive queries, revert on cancel |
| [test/query-observer.test.ts](test/query-observer.test.ts) | Loading → success, `enabled`, key changes, stale timer + focus refetch, reconnect, offline pause, polling, `select`, structural sharing, shared fetch |
| [test/mutation.test.ts](test/mutation.test.ts) | Callback order, no retries by default, optimistic update with rollback, awaiting `onSettled` before success |
| [test/react.test.tsx](test/react.test.tsx) | Rendering through loading and data, one request for two components, mutation + invalidation, errors, key changes, focus refetch, missing provider |
| [test/types.test-d.ts](test/types.test-d.ts) | Data inference from `queryFn` and `select`, result narrowing, typed key in the context, `queryOptions` tags, mutation and hook types |
