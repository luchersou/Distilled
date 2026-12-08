/**
 * The pure API: compute without running.
 *
 * `transition(machine, snapshot, event)` returns the next snapshot and the
 * actions that *would* run, and runs none of them: no timers start, no
 * child starts, nothing is sent. The same algorithm the actor uses, minus
 * the actor. Useful for tests, for server-side workflows that store the
 * snapshot between requests, and for understanding a machine step by step.
 */
import { Actor } from './actor.ts'
import type { ActorScope, AnyActorLogic, EventFrom, ExecutableAction, InputFrom, SnapshotFrom } from './types.ts'

/** A scope that collects actions instead of executing them. */
function createInertScope(collected: ExecutableAction[]): ActorScope {
  const self = new Actor({ getInitialSnapshot: () => ({ status: 'active' }), transition: (snapshot) => snapshot })
  return {
    self,
    id: self.id,
    system: self.system,
    logger: () => {},
    defer: () => {},
    emit: () => {},
    actionExecutor: (action) => collected.push(action),
  }
}

export function initialTransition<TLogic extends AnyActorLogic>(
  logic: TLogic,
  input?: InputFrom<TLogic>,
): [SnapshotFrom<TLogic>, ExecutableAction[]] {
  const actions: ExecutableAction[] = []
  const snapshot = logic.getInitialSnapshot(createInertScope(actions), input)
  return [snapshot, actions]
}

export function transition<TLogic extends AnyActorLogic>(
  logic: TLogic,
  snapshot: SnapshotFrom<TLogic>,
  event: EventFrom<TLogic>,
): [SnapshotFrom<TLogic>, ExecutableAction[]] {
  const actions: ExecutableAction[] = []
  const next = logic.transition(snapshot, event, createInertScope(actions))
  return [next, actions]
}

export function getNextSnapshot<TLogic extends AnyActorLogic>(
  logic: TLogic,
  snapshot: SnapshotFrom<TLogic>,
  event: EventFrom<TLogic>,
): SnapshotFrom<TLogic> {
  return transition(logic, snapshot, event)[0]
}
