/**
 * Built-in actions.
 *
 * An action is a *description* of an effect, not the effect itself.
 * `sendTo(child, event)` does not send anything when you write it, and not
 * even when the transition is computed. It resolves to "send this event to
 * that actor", and the actor carries that out after the transition. This
 * split is what lets `transition()` be pure: it returns the new snapshot
 * plus the list of effects, and runs none of them.
 *
 * Each built-in has two halves (see `BuiltinAction` in types.ts):
 *   resolve  during the transition: may compute a new snapshot (assign,
 *            spawn) or queue an internal event (raise without delay)
 *   execute  the effect itself, run by the actor (send, schedule, start a child)
 */
import { Actor } from './actor.ts'
import type { StateMachine } from './machine.ts'
import { cloneMachineSnapshot } from './snapshot.ts'
import type {
  ActionArgs,
  AnyActorLogic,
  AnyActorRef,
  AnyMachineSnapshot,
  BuiltinAction,
  EventObject,
  MachineContext,
  Spawner,
  ActorScope,
} from './types.ts'

type Expr<TContext, TEvent extends EventObject, T> = T | ((args: ActionArgs<TContext, TEvent>, params: any) => T)

function resolveExpr<TContext, TEvent extends EventObject, T>(
  expr: Expr<TContext, TEvent, T>,
  args: ActionArgs<TContext, TEvent>,
  params: unknown,
): T {
  return typeof expr === 'function' ? (expr as (args: ActionArgs<TContext, TEvent>, params: unknown) => T)(args, params) : expr
}

// ── assign ────────────────────────────────────────────────────────────

export interface AssignArgs<TContext, TEvent extends EventObject> extends ActionArgs<TContext, TEvent> {
  /** Creates a child actor owned by this machine, kept in `snapshot.children`. */
  spawn: Spawner
}

export type PropertyAssigner<TContext, TEvent extends EventObject> = {
  [K in keyof TContext]?: TContext[K] | ((args: AssignArgs<TContext, TEvent>, params: any) => TContext[K])
}

/**
 * The only way to change the context. It runs during the transition, so
 * later actions of the same transition already see the new values.
 */
export function assign<TContext extends MachineContext, TEvent extends EventObject>(
  assignment: PropertyAssigner<TContext, TEvent> | ((args: AssignArgs<TContext, TEvent>, params: any) => Partial<TContext>),
): BuiltinAction<TContext, TEvent> {
  return {
    type: 'xstate.assign',
    resolve(scope, snapshot, args, params) {
      const { spawn, children: spawned } = createChildSpawner(scope, snapshot.machine, args.event, args.context)
      const assignArgs = { ...args, spawn }
      const partial =
        typeof assignment === 'function'
          ? assignment(assignArgs, params)
          : Object.fromEntries(
              Object.entries(assignment).map(([key, value]) => [
                key,
                typeof value === 'function' ? value(assignArgs, params) : value,
              ]),
            )
      return [
        cloneMachineSnapshot(snapshot, {
          context: { ...snapshot.context, ...partial },
          children: { ...snapshot.children, ...spawned },
        }),
        undefined,
      ]
    },
  }
}

// ── raise, sendTo, sendParent, cancel ───────────────────────────────

interface SendOptions<TContext, TEvent extends EventObject> {
  /** Lets `cancel(id)` cancel a delayed send. */
  id?: string
  /** Milliseconds, or the name of a delay in the machine's `delays`. */
  delay?: Expr<TContext, TEvent, number> | string
}

function resolveDelay(snapshot: AnyMachineSnapshot, delay: SendOptions<any, any>['delay'], args: ActionArgs<any, any>, params: unknown) {
  if (typeof delay === 'string') {
    const configured = snapshot.machine.implementations.delays[delay]
    if (configured === undefined) throw new Error(`Delay "${delay}" is not implemented`)
    return resolveExpr(configured, args, params)
  }
  return delay === undefined ? undefined : resolveExpr(delay, args, params)
}

/**
 * Sends an event to this machine itself. Without a delay it goes to the
 * *internal* queue, which is drained before any external event: the raised
 * event is handled within the same macrostep.
 */
export function raise<TContext, TEvent extends EventObject, TRaised extends EventObject = EventObject>(
  event: Expr<TContext, TEvent, TRaised>,
  options: SendOptions<TContext, TEvent> = {},
): BuiltinAction<TContext, TEvent> {
  return {
    type: 'xstate.raise',
    resolve(_scope, snapshot, args, params, { internalQueue }) {
      const resolvedEvent = resolveExpr(event, args, params)
      const delay = resolveDelay(snapshot, options.delay, args, params)
      if (delay === undefined) internalQueue.push(resolvedEvent)
      return [snapshot, { event: resolvedEvent, id: options.id, delay }]
    },
    execute(scope, params) {
      const { event, id, delay } = params as { event: EventObject; id?: string; delay?: number }
      if (delay !== undefined) scope.system.scheduler.schedule(scope.self, scope.self, event, delay, id)
    },
  }
}

/** Sends an event to another actor: a child by id, or any actor ref. */
export function sendTo<TContext, TEvent extends EventObject, TSent extends EventObject = EventObject>(
  to: Expr<TContext, TEvent, AnyActorRef | string>,
  event: Expr<TContext, TEvent, TSent>,
  options: SendOptions<TContext, TEvent> = {},
): BuiltinAction<TContext, TEvent> {
  return {
    type: 'xstate.sendTo',
    resolve(_scope, snapshot, args, params) {
      const resolvedTo = resolveExpr(to, args, params)
      const target = typeof resolvedTo === 'string' ? snapshot.children[resolvedTo] : resolvedTo
      if (!target) throw new Error(`Unable to send event to actor '${String(resolvedTo)}' from machine '${snapshot.machine.id}'.`)
      return [snapshot, { to: target, event: resolveExpr(event, args, params), id: options.id, delay: resolveDelay(snapshot, options.delay, args, params) }]
    },
    execute(scope, params) {
      const { to, event, id, delay } = params as { to: AnyActorRef; event: EventObject; id?: string; delay?: number }
      if (delay !== undefined) {
        scope.system.scheduler.schedule(scope.self, to, event, delay, id)
        return
      }
      // After the snapshot is stored: the receiver may answer at once.
      scope.defer(() => scope.system._relay(scope.self, to, event))
    },
  }
}

export function sendParent<TContext, TEvent extends EventObject, TSent extends EventObject = EventObject>(
  event: Expr<TContext, TEvent, TSent>,
  options: SendOptions<TContext, TEvent> = {},
): BuiltinAction<TContext, TEvent> {
  return { ...sendTo<TContext, TEvent, TSent>(({ self }) => self.parent!, event, options), type: 'xstate.sendParent' }
}

/** Cancels a delayed `raise` or `sendTo` by its id. */
export function cancel<TContext, TEvent extends EventObject>(id: Expr<TContext, TEvent, string>): BuiltinAction<TContext, TEvent> {
  return {
    type: 'xstate.cancel',
    resolve(_scope, snapshot, args, params) {
      return [snapshot, resolveExpr(id, args, params)]
    },
    execute(scope, sendId) {
      scope.system.scheduler.cancel(scope.self, sendId as string)
    },
  }
}

// ── log, emit ─────────────────────────────────────────────────────────

export function log<TContext, TEvent extends EventObject>(
  value: string | ((args: ActionArgs<TContext, TEvent>, params: any) => unknown) = ({ context, event }) => ({ context, event }),
  label?: string,
): BuiltinAction<TContext, TEvent> {
  return {
    type: 'xstate.log',
    resolve(_scope, snapshot, args, params) {
      return [snapshot, { value: typeof value === 'function' ? value(args, params) : value, label }]
    },
    execute(scope, params) {
      const { value: resolved, label: resolvedLabel } = params as { value: unknown; label?: string }
      if (resolvedLabel) scope.logger(resolvedLabel, resolved)
      else scope.logger(resolved)
    },
  }
}

/** Emits an event to whoever listens with `actor.on(type, handler)`: a way out to the outside world. */
export function emit<TContext, TEvent extends EventObject, TEmitted extends EventObject = EventObject>(event: Expr<TContext, TEvent, TEmitted>): BuiltinAction<TContext, TEvent> {
  return {
    type: 'xstate.emit',
    resolve(_scope, snapshot, args, params) {
      return [snapshot, resolveExpr(event, args, params)]
    },
    execute(scope, resolved) {
      scope.defer(() => scope.emit(resolved as EventObject))
    },
  }
}

// ── spawnChild, stopChild ───────────────────────────────────────────

interface SpawnOptions {
  id?: string
  systemId?: string | undefined
  input?: unknown
  syncSnapshot?: boolean
}

/** Starts a child actor. `invoke` uses it on entry; you can use it in any action list. */
export function spawnChild<TContext, TEvent extends EventObject>(
  src: AnyActorLogic | string,
  options: SpawnOptions = {},
): BuiltinAction<TContext, TEvent> {
  return {
    type: 'xstate.spawnChild',
    resolve(scope, snapshot, args) {
      const child = createChild(scope, snapshot.machine, src, options, args)
      return [cloneMachineSnapshot(snapshot, { children: { ...snapshot.children, [child.id]: child } }), child]
    },
  }
}

/** Stops a child and forgets it. `invoke` uses it on exit. */
export function stopChild<TContext, TEvent extends EventObject>(
  actor: Expr<TContext, TEvent, AnyActorRef | string>,
): BuiltinAction<TContext, TEvent> {
  return {
    type: 'xstate.stopChild',
    resolve(_scope, snapshot, args, params) {
      const resolved = resolveExpr(actor, args, params)
      const child = typeof resolved === 'string' ? snapshot.children[resolved] : resolved
      if (!child) return [snapshot, undefined]
      const { [child.id]: _removed, ...children } = snapshot.children
      return [cloneMachineSnapshot(snapshot, { children }), child]
    },
    execute(scope, child) {
      if (child) scope.defer(() => (child as AnyActorRef).stop())
    },
  }
}

/**
 * Creates (but does not start) a child actor. It starts once the transition
 * that created it is complete, so it can never send an event to a parent
 * that is still in the middle of a transition.
 */
function createChild(
  scope: ActorScope,
  machine: StateMachine<any, any, any, any>,
  src: AnyActorLogic | string,
  options: SpawnOptions,
  args: { context: unknown; event: unknown },
): AnyActorRef {
  const logic = typeof src === 'string' ? machine.implementations.actors[src] : src
  if (!logic) throw new Error(`Actor logic '${String(src)}' not implemented in machine '${machine.id}'`)
  const input = typeof options.input === 'function' ? options.input({ context: args.context, event: args.event, self: scope.self }) : options.input
  const child = new Actor(logic, {
    id: options.id,
    parent: scope.self,
    systemId: options.systemId,
    input,
    syncSnapshot: options.syncSnapshot ?? false,
  })
  scope.defer(() => {
    if (child.status !== 'stopped') child.start()
  })
  return child
}

/** `spawn` for `assign` and for a `context` factory: the children it creates are collected for the snapshot. */
export function createChildSpawner(
  scope: ActorScope,
  machine: StateMachine<any, any, any, any>,
  event: unknown,
  context?: unknown,
): { spawn: Spawner; children: Record<string, AnyActorRef> } {
  const children: Record<string, AnyActorRef> = {}
  const spawn: Spawner = (src, options = {}) => {
    const child = createChild(scope, machine, src, options, { context, event })
    children[child.id] = child
    return child
  }
  return { spawn, children }
}
