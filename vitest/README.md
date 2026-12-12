# Vitest — conceptual model

A small, readable reimplementation of the core ideas behind
[**Vitest**](https://github.com/vitest-dev/vitest), the test framework, in
TypeScript. It is meant to be studied, not used in production: about 2,700
lines of code (about 3,600 with comments) that show how the real test runner
works. It covers the collector and the runner (hooks, fixtures, timeouts,
retries, concurrency, `.only` and `-t`), `expect` with its matchers and
asymmetric matchers, spies, fake timers, snapshots on disk and inline, a pool
of worker threads, the default reporter, and watch mode driven by a module
graph. Names, data structures and output follow Vitest 5, so the original's
source reads as a familiar place afterwards.

Original project: **https://github.com/vitest-dev/vitest**

## Architecture in one picture

```
 main thread                                   worker thread (one per test file)
 ───────────                                   ─────────────────────────────────
 find test files ──► pool ──── workerData ───► resolve hook: 'vitest' → src/index.ts,
                     (≤ CPUs - 1 threads)                     record (module, importer)
                                                     │
                                               COLLECT: import the file; describe/test only
                                               record; describe callbacks run; ids; .only, -t
                                                     │
 state (id → task) ◄──── collected: the tree ────────┤
                                                     │
                                               RUN: beforeAll ─► for each test:
                                                 beforeEach ─► body ─► afterEach ─► cleanups
                                                 (expect throws; snapshots compared; results
                                                  recorded, never thrown past the test)
 state.updateTasks ◄──── [id, result] packs ─────────┤
                                                     │
 reporter: file lines, ◄──── done: snapshots, ───────┘
 failures, summary            module edges, unhandled errors

 watch: a file changes ─► walk its importers in the module graph ─► the test files to run again
```

| Concept | Where |
| --- | --- |
| The task tree: files, suites, tests, results | [src/runner/types.ts](src/runner/types.ts) |
| `test.only.concurrent(...)`: the chainable API | [src/runner/chain.ts](src/runner/chain.ts) |
| The collector: `describe` and `test` record, `each`, `skipIf`, `extend` | [src/runner/suite.ts](src/runner/suite.ts) |
| Functions kept off the tasks, so the tree can cross threads | [src/runner/map.ts](src/runner/map.ts) |
| Hooks, `onTestFinished`, `onTestFailed` | [src/runner/hooks.ts](src/runner/hooks.ts) |
| Fixtures: read from the test's parameters, set up around `use` | [src/runner/fixture.ts](src/runner/fixture.ts) |
| The test context, `skip()`, timeouts on real timers | [src/runner/context.ts](src/runner/context.ts) |
| Collection: import, collect, ids, `.only` and `-t` | [src/runner/collect.ts](src/runner/collect.ts) |
| Running: hook order, retries, concurrent groups, `test.fails` | [src/runner/run.ts](src/runner/run.ts) |
| Deep equality, subsets, custom testers | [src/expect/jest-utils.ts](src/expect/jest-utils.ts) |
| Asymmetric matchers: `expect.any(Number)` | [src/expect/asymmetric.ts](src/expect/asymmetric.ts) |
| The built-in matchers | [src/expect/matchers.ts](src/expect/matchers.ts) |
| `expect`: `.not`, `.resolves`, `.rejects`, `soft`, `extend`, `assertions` | [src/expect/index.ts](src/expect/index.ts) |
| Spies: `vi.fn`, `vi.spyOn` | [src/spy/index.ts](src/spy/index.ts) |
| Fake timers and `Date` | [src/integrations/timers.ts](src/integrations/timers.ts) |
| `vi` | [src/integrations/vi.ts](src/integrations/vi.ts) |
| Snapshot files: keys, counters, update modes, obsolete entries | [src/snapshot/state.ts](src/snapshot/state.ts) |
| Inline snapshots: the call site from a stack, the test file rewritten | [src/snapshot/inline.ts](src/snapshot/inline.ts) |
| The snapshot matchers | [src/snapshot/matchers.ts](src/snapshot/matchers.ts) |
| `VitestTestRunner`: expect and snapshots plugged into the runner core | [src/runtime/test-runner.ts](src/runtime/test-runner.ts) |
| Values on one line for messages (loupe) | [src/utils/display.ts](src/utils/display.ts) |
| Values over lines for snapshots and diffs (pretty-format) | [src/utils/pretty-format.ts](src/utils/pretty-format.ts) |
| The diff under a failed assertion | [src/utils/diff.ts](src/utils/diff.ts) |
| Errors as data, with their diff | [src/utils/error.ts](src/utils/error.ts) |
| Real timers, captured before any test can fake them | [src/utils/safe-timers.ts](src/utils/safe-timers.ts) |
| The worker: a file, the `vitest` alias, the module graph | [src/node/worker.ts](src/node/worker.ts) |
| The pool of worker threads | [src/node/pool.ts](src/node/pool.ts) |
| The main thread's copy of the tree | [src/node/state.ts](src/node/state.ts) |
| The default reporter | [src/node/reporter.ts](src/node/reporter.ts) |
| The module graph and the file watcher | [src/node/watcher.ts](src/node/watcher.ts) |
| `startVitest`: files, pool, state, reporter, reruns | [src/node/core.ts](src/node/core.ts) |
| The command line | [src/node/cli.ts](src/node/cli.ts) |
| What test files import | [src/index.ts](src/index.ts) |

## Getting started

Requires **Node.js 22.18+**, so that `.ts` files run directly (in worker
threads too) and `module.registerHooks` exists. There are no runtime
dependencies and nothing to install besides the dev tools. The model's own
tests run on the real Vitest.

```bash
npm install
npm test          # the runner, expect, spies and timers, snapshots, the node side
npm run typecheck # tsc --noEmit
npm run example   # a project run by the model: a failure, snapshots, the tree, watch mode
```

## API

Test files are written as for Vitest. When the model runs them, the worker
resolves `vitest` to [src/index.ts](src/index.ts):

```ts
import { beforeEach, describe, expect, it, test, vi } from 'vitest'

describe('cart', () => {
  let cart: Cart
  beforeEach(() => {
    cart = new Cart()
  })

  it('adds up', () => {
    cart.add('apple', 50, 2)
    expect(cart.total).toBe(100)
    expect(cart.items).toMatchInlineSnapshot()
  })

  it.each([[0, '$0.00'], [5, '$0.05']])('formatPrice(%i) is %s', (cents, text) => {
    expect(formatPrice(cents)).toBe(text)
  })
})

const it2 = test.extend({
  db: async ({}, use) => {
    const db = await connect()
    await use(db) // the test runs here
    await db.close()
  },
})
it2('reads', async ({ db }) => {
  vi.useFakeTimers()
  const onSave = vi.fn()
  db.saveLater(onSave, 1000)
  vi.advanceTimersByTime(1000)
  expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ ok: true }))
})
```

Running them, from code or from the command line:

```ts
import { startVitest } from './src/node/core.ts'

const vitest = await startVitest({ root: 'my-project', watch: false })
vitest.hasFailed() // false when every test passed
```

```bash
node src/node/cli.ts [run|watch] [filters...] [-t name-pattern] [-u] [--root dir]
```

Options of `startVitest`: `root`, `include` (a RegExp; default
`*.test.ts`/`*.spec.ts` and friends), `filters` (substrings of paths),
`testNamePattern`, `update` (`-u`), `ci` (missing snapshots fail), `watch`,
`maxWorkers`, `colors`, and `config`: `testTimeout` (5000), `hookTimeout`
(10000), `retry` (0), `maxConcurrency` (5).

### Behaviors that match Vitest

- **Collect first, run second.** `describe` and `test` only record. The whole
  tree exists before the first test runs, which is how a `.only` at the end
  of a file skips the tests above it, and how `-t` can skip a whole suite
  (and its `beforeAll`) when nothing in it matches.
- **A failure stays in its test.** Every error is caught and stored on the
  test's result as plain data (message, stack, diff); the neighbors run as
  if nothing happened. A failing `beforeAll` skips its suite and still runs
  its `afterAll`.
- **Hooks wrap like layers.** `beforeEach` runs from the outermost suite in;
  `afterEach` from the innermost out, each suite's hooks in reverse order;
  a cleanup returned by `beforeEach` runs after the `afterEach` hooks.
- **Fixtures are lazy.** `test.extend` fixtures are set up only for the
  tests whose first parameter names them, found by reading the function's
  source. A fixture pauses inside `await use(value)` while the test runs;
  its code after `use` is the teardown. `{ auto: true }` sets one up for
  every test.
- **Timeouts use real time.** The runner captured `setTimeout` before any test
  could fake it, so a test that freezes time with `vi.useFakeTimers()` and
  hangs still times out after 5 real seconds. Only promises can time out: a
  busy loop blocks the thread, here and in Vitest.
- **Concurrent tests get their own `expect`.** The global `expect` knows the
  running test from shared state, which concurrent tests would mix up;
  `({ expect }) => ...` is bound to its test, snapshots included.
- **Assertions you forgot to await still count.** `expect(p).resolves.toBe(1)`
  without `await` is awaited after the test, and fails it if it fails.
- **Messages read like Chai, diffs like Jest.** `expected 90 to be 80 //
  Object.is equality`, then a line diff of the two values printed by
  pretty-format, where asymmetric matchers that matched do not show as
  differences. `toBe` on two equal objects suggests `toStrictEqual`.
- **Snapshots.** A `.snap` file is JavaScript, read by running it. Keys are
  the test's full name and a counter. Missing snapshots are written, except
  in CI; mismatches fail with a diff unless the run is `-u`; keys no test
  checked are reported as obsolete, and `-u` removes them. A skipped test's
  snapshots are not obsolete.
- **Inline snapshots rewrite the test file.** The matcher finds its own call
  site in a stack trace, and after the file has run the template literal is
  written inside `toMatchInlineSnapshot(...)`, indented to match.
- **One worker per file.** Each test file runs in a fresh worker thread, so
  module state never leaks between files and a changed file is read again.
  Results travel as messages: the tree once, then `[id, result]` packs.
- **Watch mode reruns only what a change affects.** Workers report every
  import they resolve; a changed module is walked up through its importers
  to the test files that depend on it, however indirectly.

## What this model leaves out

This model covers only the core of Vitest. It does not include:

- Vite: no transform pipeline, plugins, `vite.config`, aliases, CSS, JSX or
  TypeScript features beyond what Node strips. Test files are run by Node
  directly, and the module graph comes from a resolve hook instead of
  Vite's. No source maps either: stripped types keep positions as they are
- module mocking (`vi.mock`, `vi.doMock`, `__mocks__`, hoisting), which
  needs a transform; also `vi.hoisted`, `vi.importActual`, `vi.stubEnv`
- configuration files, projects and workspaces, `globals: true`, setup
  files, global setup, environments (jsdom, happy-dom), `pool: 'forks'` and
  `vmThreads`, sharding, sequencing options, `bail`, `--changed`, keyboard
  shortcuts in watch mode
- browser mode, coverage, type testing (`expectTypeOf`, `*.test-d.ts`),
  benchmarks, the UI, in-source testing, and every reporter except the
  default one (which also prints only on a file's completion, not live)
- Chai itself: the matchers are written in Jest's `{ pass, message }` shape;
  no `expect(x).to.be.equal`, `assert`, `should`, `expect.poll`, property
  matchers in snapshots, snapshot serializers, file snapshots, `aroundEach`,
  `test.for`, template-table `each`, tags, or `repeats`
- fake timers are a small clock of their own (no `@sinonjs/fake-timers`):
  no `nextTick`, `queueMicrotask` or `performance.now` faking, and
  `Intl`, `requestAnimationFrame` and friends are left alone

## Tests

| File | What it proves |
| --- | --- |
| [test/runner.test.ts](test/runner.test.ts) | The tree collected before anything runs, async `describe`, ids, an import error failing the file, `.only` through nesting, skip/todo/skipIf/runIf, `-t`, `each` titles and arguments, hook order with cleanups and `onTestFinished`, a failing `beforeAll`, a failing `afterEach` and `onTestFailed`, failures isolated, timeouts with fake timers installed, retries, concurrency up to `maxConcurrency`, `test.fails`, `context.skip`, task updates, fixtures (lazy, dependencies, teardown order, auto, overrides, errors, cycles), `expect.assertions`, unawaited assertions, `expect.soft`, `context.expect` in concurrent tests |
| [test/expect.test.ts](test/expect.test.ts) | `toEqual` vs. `toStrictEqual`, dates, maps, sets, cycles, asymmetric matchers anywhere, `toMatchObject` subsets, Chai-style messages with `.not`, the `toStrictEqual` hint, the other matchers, `toThrow` in its five forms, `resolves` and `rejects`, `expect.extend` (asymmetric too), custom equality testers, the assertion count, the stack starting at the test, both value printers, diffs with matched asymmetric matchers hidden |
| [test/vi.test.ts](test/vi.test.ts) | Calls, results, contexts, instances, settled promises, once implementations, `withImplementation`, clear vs. reset, the global call order, the spy matchers, `spyOn` on methods, getters and prototypes with restore, `stubGlobal`; fake timers in order, intervals, `Date`, the loop limit, `runOnlyPendingTimers`, async ticks, Node-like handles, `waitFor` |
| [test/snapshot.test.ts](test/snapshot.test.ts) | Written then compared, the `.snap` format with escapes, CI mode, `-u` updating and removing obsolete keys, finding the call site, indentation in and out, rewriting calls, mismatch diffs in a run, counters after a retry, skipped tests keeping their snapshots, inline snapshots and `toThrowErrorMatchingSnapshot` in a real file, read back on the next run |
| [test/node.test.ts](test/node.test.ts) | One worker per file (module state not shared), a file that cannot import, unhandled errors, the reporter's lines, diff, code frame and summary, `-t` and file filters, CLI arguments, the importers walk, and watch mode learning the graph from the workers and rerunning only the affected files |
