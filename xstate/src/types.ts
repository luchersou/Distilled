/**
 * The vocabulary: events, configs, actions, guards, snapshots and actors.
 *
 * Two families of types live here. Config types describe what you write
 * (`createMachine({ states: { ... } })`), and they carry the context and
 * event types into every callback, so `({ context, event }) => ...` is typed
 * without annotations. Runtime types describe what the library passes
 * around: snapshots, actor logic and actor scopes.
 *
 * The original's `types.ts` is about 2,700 lines, mostly generics that
 * check names of actions, guards, actors and delays. This model keeps the
 * two parameters that matter most, the context and the events.
 */
import type { Actor } from './actor.ts'
import type { StateMachine } from './machine.ts'
import type { StateNode } from './state-node.ts'
import type { ActorSystem } from './system.ts'

// ── Events and values ──────────────────────────────────────────────────

export interface EventObject {
  type: string
}
export type AnyEventObject = EventObject & { [key: string]: any }
export type MachineContext = Record<string, any>

/** `'idle'`, or `{ checkout: 'payment' }`, or `{ player: { playback: 'playing', volume: 'muted' } }`. */
export type StateValue = string | { [key: string]: StateValue }

/** The events a descriptor matches: `'SUBMIT'`, `'mouse.*'` or `'*'`. */
export type ExtractEvent<TEvent extends EventObject, TDescriptor extends string> = string extends TEvent['type']
  ? TEvent // events not declared: any event may arrive
  : TDescriptor extends '*'
  ? TEvent
  : TDescriptor extends `${infer Prefix}.*`
    ? Extract<TEvent, { type: `${Prefix}.${string}` }>
    : Extract<TEvent, { type: TDescriptor }>

/** Sent to a machine when one of its compound or parallel states reaches its final state. */
export interface DoneStateEvent<TOutput = unknown> {
  type: `xstate.done.state.${string}`
  output: TOutput
}
/** Sent to a parent when an invoked or spawned child finishes. */
export interface DoneActorEvent<TOutput = any> {
  type: `xstate.done.actor.${string}`
  output: TOutput
  actorId: string
}
/** Sent to a parent when a child fails. */
export interface ErrorActorEvent {
  type: `xstate.error.actor.${string}`
  error: unknown
  actorId: string
}
/** Sent to a parent on every snapshot of a child invoked with `onSnapshot`. */
export interface SnapshotEvent {
  type: `xstate.snapshot.${string}`
  snapshot: Snapshot
}

// ── Actions ───────────────────────────────────────────────────────────

export interface ActionArgs<TContext, TEvent extends EventObject> {
  context: TContext
  event: TEvent
  self: AnyActorRef
  system: ActorSystem
}

export type ActionFunction<TContext, TEvent extends EventObject> = (
  args: ActionArgs<TContext, TEvent>,
  params: any,
) => void

/**
 * A built-in action (`assign`, `raise`, `sendTo`, `spawnChild`...).
 *
 * It works in two phases. `resolve` runs *during* the transition and may
 * return a new snapshot, which is how `assign` changes the context. It must
 * stay pure. `execute` holds the side effect (send a message, start a
 * child), and the actor runs it, or `transition()` returns it to you.
 */
export interface BuiltinAction<TContext = any, TEvent extends EventObject = any> {
  readonly type: `xstate.${string}`
  resolve(
    scope: ActorScope,
    snapshot: AnyMachineSnapshot,
    args: ActionArgs<TContext, TEvent>,
    params: unknown,
    extra: { internalQueue: AnyEventObject[] },
  ): [snapshot: AnyMachineSnapshot, params: unknown, actions?: Array<Action<TContext, TEvent>>]
  execute?(scope: ActorScope, params: unknown): void
  /** Phantom types, so `assign(...)` can infer them from where it is used. */
  readonly _types?: { context: TContext; event: TEvent }
}

/** Inline function, built-in, or the name of an implementation (with optional params). */
export type Action<TContext, TEvent extends EventObject> =
  | string
  | { type: string; params?: unknown }
  | ActionFunction<TContext, TEvent>
  | BuiltinAction<TContext, TEvent>

export type Actions<TContext, TEvent extends EventObject> = Action<TContext, TEvent> | Array<Action<TContext, TEvent>>

/** An action ready to run: what the actor executes, and what `transition()` returns. */
export interface ExecutableAction {
  type: string
  info: ActionArgs<any, any>
  params: unknown
  exec: (() => void) | undefined
}

// ── Guards ────────────────────────────────────────────────────────────

export interface GuardArgs<TContext, TEvent extends EventObject> {
  context: TContext
  event: TEvent
}
export type GuardPredicate<TContext, TEvent extends EventObject> = (args: GuardArgs<TContext, TEvent>, params: any) => boolean

/** `and`, `or`, `not`, `stateIn`: guards that need the snapshot or the machine's other guards. */
export interface BuiltinGuard {
  readonly type: `xstate.${string}`
  check(args: GuardArgs<any, any>, snapshot: AnyMachineSnapshot): boolean
}

export type Guard<TContext, TEvent extends EventObject> =
  | string
  | { type: string; params?: unknown }
  | GuardPredicate<TContext, TEvent>
  | BuiltinGuard

// ── Configs ───────────────────────────────────────────────────────────

export interface TransitionConfig<TContext, TEvent extends EventObject> {
  /** `'sibling'`, `'.child'`, `'#id'`, or several (one per parallel region). Omit for a targetless transition. */
  target?: string | string[]
  guard?: Guard<TContext, TEvent>
  actions?: Actions<TContext, TEvent>
  /** Exit and re-enter the source state even when the target is inside it. */
  reenter?: boolean
  description?: string
}

export type TransitionConfigOrTarget<TContext, TEvent extends EventObject> =
  | string
  | undefined
  | TransitionConfig<TContext, TEvent>
  | Array<string | TransitionConfig<TContext, TEvent>>

/** `'mouse.click'` → `'mouse.*'`; `'a.b.c'` → `'a.*' | 'a.b.*'`. */
type PartialDescriptors<T extends string> = T extends `${infer Head}.${infer Rest}` ? `${Head}.*` | `${Head}.${PartialDescriptors<Rest>}` : never

export type TransitionsConfig<TContext, TEvent extends EventObject> = string extends TEvent['type']
  ? { [descriptor: string]: TransitionConfigOrTarget<TContext, TEvent> }
  : {
      [K in TEvent['type'] | PartialDescriptors<TEvent['type']> | '*']?: TransitionConfigOrTarget<TContext, ExtractEvent<TEvent, K>>
    }

export interface InvokeConfig<TContext, TEvent extends EventObject> {
  id?: string
  /** Registers the child under this name, so any actor in the system can find it. */
  systemId?: string
  /** Actor logic, or the name of one in the machine's `actors`. */
  src: AnyActorLogic | string
  input?: unknown | ((args: { context: TContext; event: TEvent; self: AnyActorRef }) => unknown)
  onDone?: TransitionConfigOrTarget<TContext, DoneActorEvent>
  onError?: TransitionConfigOrTarget<TContext, ErrorActorEvent>
  onSnapshot?: TransitionConfigOrTarget<TContext, SnapshotEvent>
}

export interface StateNodeConfig<TContext, TEvent extends EventObject> {
  id?: string
  /** Inferred when omitted: `compound` with `states`, `atomic` without. */
  type?: 'atomic' | 'compound' | 'parallel' | 'final' | 'history'
  /** The child to enter by default (compound states). */
  initial?: string
  states?: Record<string, StateNodeConfig<TContext, TEvent>>
  on?: TransitionsConfig<TContext, TEvent>
  /** Eventless transitions, taken as soon as their guard holds. */
  always?: TransitionConfigOrTarget<TContext, TEvent>
  /** Delayed transitions: `{ 1000: 'timeout' }`, or a named delay. */
  after?: Record<string | number, TransitionConfigOrTarget<TContext, TEvent>>
  entry?: Actions<TContext, TEvent>
  exit?: Actions<TContext, TEvent>
  invoke?: InvokeConfig<TContext, TEvent> | Array<InvokeConfig<TContext, TEvent>>
  /** Taken when this compound state reaches a final child, or every region of this parallel state does. */
  onDone?: TransitionConfigOrTarget<TContext, DoneStateEvent>
  tags?: string | string[]
  /** For a final state: the data carried by its done event. */
  output?: unknown | ((args: { context: TContext; event: TEvent }) => unknown)
  meta?: Record<string, unknown>
  description?: string
  /** For a history state: remember the direct child (`shallow`) or the whole configuration (`deep`). */
  history?: 'shallow' | 'deep'
  /** For a history state: where to go when there is no history yet. */
  target?: string
}

export interface MachineConfig<TContext extends MachineContext, TEvent extends EventObject, TInput = any, TOutput = unknown>
  extends Omit<StateNodeConfig<TContext, TEvent>, 'output'> {
  /** Typing hints only: `types: {} as { context: ...; events: ... }`. */
  types?: { context?: TContext; events?: TEvent; input?: TInput; output?: TOutput }
  context?: TContext | ((args: { input: TInput; self: AnyActorRef; spawn: Spawner }) => TContext)
  /** The actor's output when the machine reaches a top-level final state. */
  output?: (args: { context: TContext; event: AnyEventObject }) => TOutput
}

export interface MachineImplementations {
  actions: Record<string, ActionFunction<any, any> | BuiltinAction>
  guards: Record<string, GuardPredicate<any, any> | BuiltinGuard>
  actors: Record<string, AnyActorLogic>
  delays: Record<string, number | ((args: ActionArgs<any, any>) => number)>
}

// ── Snapshots and actors ──────────────────────────────────────────────

export interface Snapshot<TOutput = unknown> {
  status: 'active' | 'done' | 'error' | 'stopped'
  output?: TOutput
  error?: unknown
}

/** Which children each history state remembers, by history node id. */
export type HistoryValue = Record<string, StateNode[]>

export interface MachineSnapshot<TContext extends MachineContext = any, TEvent extends EventObject = any, TOutput = unknown>
  extends Snapshot<TOutput> {
  machine: StateMachine<TContext, TEvent, any, TOutput>
  value: StateValue
  context: TContext
  children: Record<string, AnyActorRef>
  historyValue: HistoryValue
  tags: Set<string>
  /** The active state nodes, in document order. */
  _nodes: StateNode[]
  /** `matches('checkout')`, `matches({ checkout: 'payment' })` */
  matches(value: StateValue): boolean
  hasTag(tag: string): boolean
  /** Would this event cause a transition with a target or actions right now? */
  can(event: TEvent): boolean
  /** The `meta` of every active state, by state id. */
  getMeta(): Record<string, Record<string, unknown>>
  toJSON(): { value: StateValue; context: TContext; status: string; output?: TOutput; error?: unknown }
}
export type AnyMachineSnapshot = MachineSnapshot<any, any, any>

/**
 * What an actor runs. A machine is one kind of logic; a promise, a callback
 * and a reducer are others. The actor does not care: it feeds events to
 * `transition` and publishes the snapshots.
 */
export interface ActorLogic<TSnapshot extends Snapshot<any>, TEvent extends EventObject, TInput = any> {
  getInitialSnapshot(scope: ActorScope, input: TInput): TSnapshot
  transition(snapshot: TSnapshot, event: TEvent, scope: ActorScope): TSnapshot
  /** Starts side effects (a promise, a callback) once the actor starts. */
  start?(snapshot: TSnapshot, scope: ActorScope): void
}
export type AnyActorLogic = ActorLogic<any, any, any>

type IsAny<T> = 0 extends 1 & T ? true : false
export type SnapshotFrom<T> = IsAny<T> extends true ? any : T extends ActorLogic<infer S, any, any> ? S : never
export type EventFrom<T> = IsAny<T> extends true ? any : T extends ActorLogic<any, infer E, any> ? E : never
export type InputFrom<T> = IsAny<T> extends true ? any : T extends ActorLogic<any, any, infer I> ? I : never

/** Everything logic may use from the actor running it. */
export interface ActorScope {
  self: AnyActorRef
  id: string
  system: ActorSystem
  /** Runs `fn` after the new snapshot is stored, before observers hear about it. */
  defer(fn: () => void): void
  /** Hands an action over: executed now by a running actor, or collected by `transition()`. */
  actionExecutor(action: ExecutableAction): void
  emit(event: EventObject): void
  logger: (...args: unknown[]) => void
}

export type AnyActorRef = Actor<any>

export type Spawner = (
  logic: AnyActorLogic | string,
  options?: { id?: string; systemId?: string; input?: unknown; syncSnapshot?: boolean },
) => AnyActorRef

export interface Observer<T> {
  next?: (value: T) => void
  error?: (error: unknown) => void
  complete?: () => void
}
export interface Subscription {
  unsubscribe(): void
}
