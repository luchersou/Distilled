# XState — conceptual model

A small, readable reimplementation of the core ideas behind
[**XState**](https://github.com/statelyai/xstate) (v5), the state machine
and actor library for JavaScript, in TypeScript. It is meant to be studied,
not used in production: about 1,800 lines of code (about 2,400 with
comments) that show how the real library works. It follows the same
algorithm as the original, the W3C's SCXML one, so nested states, parallel
regions, history and the order of entry and exit actions behave the same.

Original project: **https://github.com/statelyai/xstate** (package `xstate`, v5.33)

## Architecture in one picture

```
createMachine(config) ──► StateNode tree      (atomic · compound · parallel · final · history)
                          + implementations   (named actions, guards, actors, delays)
        │
        │  pure:  machine.transition(snapshot, event) ──► next snapshot + actions to run
        │           macrostep(event)
        │             microstep: exit states (deepest first, record history)
        │                        → transition actions → enter states (outermost first)
        │             then, until at rest: eventless `always` transitions,
        │                                  internal events (raise, done.state)
        ▼
createActor(machine) ──► Actor:  mailbox ─► logic.transition ─► update
                                 one event at a time        store snapshot → deferred effects
                                 (run-to-completion)        → observers → done/error to parent
                           │
                           ├─ children: invoke (lives with a state) · spawn (lives in context)
                           │    fromPromise · fromCallback · fromTransition · another machine
                           └─ system: delayed events (`after`, delayed raise/sendTo), systemId registry
```

| Concept | Where |
| --- | --- |
| The vocabulary: events, configs, actions, guards, snapshots, actor logic | [src/types.ts](src/types.ts) |
| The state node tree: kinds of nodes, targets, `after`, `onDone`, `invoke` as transitions and actions | [src/state-node.ts](src/state-node.ts) |
| Immutable snapshots: state value, `matches`, `can`, tags, meta | [src/snapshot.ts](src/snapshot.ts) |
| **The algorithm**: selecting transitions, domains, exit and entry sets, history, done events, macrostep and microstep | [src/algorithm.ts](src/algorithm.ts) |
| Guards and their combinators | [src/guards.ts](src/guards.ts) |
| Built-in actions, in two phases: resolve (pure) and execute (effect) | [src/actions.ts](src/actions.ts) |
| `StateMachine`, `createMachine`, `setup`, `provide`, `resolveState` | [src/machine.ts](src/machine.ts) |
| The pure API: `initialTransition`, `transition` | [src/transition.ts](src/transition.ts) |
| The actor: mailbox, lifecycle, observers, errors, parent and children | [src/actor.ts](src/actor.ts) |
| The actor system: message relay, scheduler for delayed events, `systemId` | [src/system.ts](src/system.ts) |
| Other kinds of logic | [src/actors/promise.ts](src/actors/promise.ts), [src/actors/callback.ts](src/actors/callback.ts), [src/actors/transition.ts](src/actors/transition.ts) |
| `waitFor`, `toPromise` | [src/wait-for.ts](src/wait-for.ts) |

## Getting started

Requires **Node.js 22.18+**, so that `.ts` files run directly. There are no
runtime dependencies.

```bash
npm install
npm test            # semantics, actions, actors and type inference
npm run typecheck   # tsc --noEmit
npm run example     # checkout, fetch with retries, a player with history, the pure API
npm run interactive # drive a music player from the terminal, one event at a time
```

`npm run interactive` prints the state as a tree, the context, the events
the machine accepts in that state, and the entry and exit actions as they
run. Type `PLAY`, `MUTE`, `POWER`... and watch it react. An event the
current state does not handle changes nothing.

## API

### Machines and actors

```ts
import { assign, createActor, setup } from './src/index.ts'

const counter = setup({
  types: {} as { context: { count: number }; events: { type: 'INC'; by: number } | { type: 'RESET' } },
  guards: { belowMax: ({ context }) => context.count < 10 },
}).createMachine({
  initial: 'active',
  context: { count: 0 },
  states: {
    active: {
      on: {
        INC: { guard: 'belowMax', actions: assign({ count: ({ context, event }) => context.count + event.by }) },
        RESET: { actions: assign({ count: 0 }) },
      },
    },
  },
})

const actor = createActor(counter)
actor.subscribe((snapshot) => console.log(snapshot.value, snapshot.context))
actor.start()
actor.send({ type: 'INC', by: 2 }) // 'active' { count: 2 }
```

Typed events reach every callback narrowed to the transition that handles
them: inside `on: { INC: ... }`, `event` is `{ type: 'INC'; by: number }`.

### State node config

| Key | Meaning |
| --- | --- |
| `type` | `'atomic'`, `'compound'`, `'parallel'`, `'final'` or `'history'`. Inferred from `states` when omitted. |
| `initial` | The child entered by default (compound states). |
| `states` | Child state nodes. |
| `on` | Transitions by event: `'NEXT'`, a partial wildcard `'mouse.*'`, or `'*'`. Exact descriptors win, then longer partial ones, then `'*'`. |
| `always` | Eventless transitions, taken as soon as their guard holds. |
| `after` | Delayed transitions: `{ 1000: 'timeout' }` or a named delay. Cancelled if the state is exited first. |
| `entry` / `exit` | Actions run on entering and exiting. |
| `invoke` | Child actors that live exactly as long as the state, with `onDone`, `onError`, `onSnapshot`. |
| `onDone` | Taken when a compound state reaches a final child, or when every region of a parallel state is done. |
| `output` | For a final state, the data of its done event. On the machine, the actor's output. |
| `tags`, `meta`, `description` | Read back with `hasTag` and `getMeta`. |
| `history`, `target` | For a history state: `'shallow'` (default) or `'deep'`, and the default target. |

A transition is a target (`'sibling'`, `'.child'`, `'#id'`), or
`{ target?, guard?, actions?, reenter? }`, or an array of them (the first
one whose guard passes is taken). Without `target` it is targetless: actions
only, nothing exited. With `reenter: true` a transition to the state itself
or a child exits and re-enters it.

### Actions and guards

| Action | Description |
| --- | --- |
| `assign(partial \| fn)` | Changes the context. Later actions of the same transition see the new values. Assigners get `spawn`. |
| `raise(event, { delay?, id? })` | Sends an event to the machine itself. Without a delay it is handled in the same macrostep. |
| `sendTo(actor \| childId, event, { delay?, id? })`, `sendParent(event)` | Sends to another actor after the transition. |
| `cancel(id)` | Cancels a delayed `raise` or `sendTo`. |
| `spawnChild(logic, { id, input })`, `stopChild(id)` | Starts or stops a child. |
| `emit(event)` | Notifies listeners registered with `actor.on(type, fn)`. |
| `log(value?, label?)` | Logs through the actor's `logger`. |

Actions can also be inline functions, or names (with optional `params`)
resolved from `setup({ actions })` or `createMachine(config, { actions })`.
Guards are inline predicates, names (with `params`), or `and([...])`,
`or([...])`, `not(g)` and `stateIn(value)`.

### Actors

| Member | Description |
| --- | --- |
| `createActor(logic, { input?, id?, systemId?, logger? })` | Creates an actor. The initial snapshot is computed now, and its effects run at `start()`. |
| `start()`, `stop()` | Stopping also stops the children and cancels the actor's delayed events. |
| `send(event)` | Queued in the mailbox, handled to completion, one at a time. Events sent before `start()` wait. |
| `getSnapshot()`, `subscribe(fn \| observer)` | Observers get `next(snapshot)`, `error(err)` and `complete()`. |
| `on(type, fn)` | Listens to emitted events (`'*'` for all). |
| `system.get(systemId)` | Any actor registered with a `systemId`, anywhere in the tree. |

Logic other than machines: `fromPromise(({ input, signal }) => promise)`,
`fromCallback(({ sendBack, receive, input }) => cleanup)` and
`fromTransition(reducer, initialState)`. When a child finishes, its parent
receives `xstate.done.actor.<id>` with the child's `output`. When a child
fails, the parent receives `xstate.error.actor.<id>`; if no `onError`
handles it, the parent fails too.

### Snapshots and the pure API

A snapshot has `value`, `context`, `status` (`active`, `done`, `error`,
`stopped`), `output`, `error`, `children`, and `matches(value)`,
`hasTag(tag)`, `can(event)`, `getMeta()`. Snapshots are never mutated.

`initialTransition(machine, input?)` and `transition(machine, snapshot,
event)` return `[snapshot, actions]` and run nothing: no timer starts, no
child starts, no message is sent. `machine.resolveState({ value, context })`
builds a snapshot in a given state, which is useful for tests.

### Behaviors that match XState

- **Order of effects:** exit actions run deepest state first, then the
  transition's actions, then entry actions outermost state first. Within a
  level, states run in document order.
- **Selection:** the innermost active state that handles an event wins, and
  each parallel region may take its own transition for the same event. When
  two transitions would exit the same state, the one from the deeper state
  wins.
- **Run-to-completion:** raised events and eventless transitions are
  handled before the next external event. An event sent to the actor from
  inside an action waits for the current one to finish.
- **Completion:** a final child raises `xstate.done.state.<parent>`. A
  parallel state is done when all its regions are. A top-level final state
  finishes the actor with the machine's `output`.
- **History:** shallow history remembers the active child, deep history
  the active leaves. Without a record, history uses its `target`, the
  parent's initial state, or every region of a parallel parent.
- **Lifetimes:** invoked actors and `after` timers belong to their state.
  Leaving it stops the actor (aborting a promise's `signal`) and cancels the
  timer.

## What this model leaves out

This model covers only the core of XState. It does not include:

- persistence and restoring (`getPersistedSnapshot`, rehydrating children
  and scheduled events), and the inspection API used by the Stately tools
- `enqueueActions`, `forwardTo`, `sendTo` to a `systemId`, initial
  transition actions, and `fromObservable` / `fromEventObservable`
- the type-level checks for names of actions, guards, actors and delays, and
  typed state values for `matches`. Here `setup` types the context, the
  events, the input and the output.
- graph utilities (`@xstate/graph`), SCXML import, the `maxIterations`
  safeguard against infinite eventless loops, and dev-mode warnings
- framework packages (`@xstate/react`, `@xstate/vue`, ...): the actor is
  enough to drive a UI with `subscribe`

## Tests

| File | What it proves |
| --- | --- |
| [test/statechart.test.ts](test/statechart.test.ts) | Through the pure API: initial entry, the exit → actions → entry order, target syntax, `reenter`, targetless transitions, selection (innermost wins, guards in order, descriptor priority, guard combinators), parallel regions, `always`, raised events, done events and output, shallow and deep history (also across parallel regions), `matches` / `can` / tags / meta |
| [test/actions.test.ts](test/actions.test.ts) | `assign` order and input, named implementations with params, `provide`, delayed `raise` and `cancel`, `after` (cancelled on exit), `sendTo` / `sendParent`, `emit`, `log`, effects returned by the pure API |
| [test/actors.test.ts](test/actors.test.ts) | Start and observers, events queued before start, run-to-completion, completion and `toPromise`, errors, `waitFor`, invoking promises (done, error, abort on exit), callbacks, child machines with output, error propagation, `spawn` and `stopChild`, `systemId`, stopping children and timers |
| [test/types.test-d.ts](test/types.test-d.ts) | Event narrowing (exact, partial wildcard, `*`), typed context and events through `setup`, `send` checked against the events, inference from a `context` factory, promise output types |
