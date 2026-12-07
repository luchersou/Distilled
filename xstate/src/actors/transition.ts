/**
 * fromTransition: a reducer as an actor.
 *
 * `(state, event) => state`, the simplest logic there is. It shows that a
 * state machine is not special: anything with an initial state and a
 * transition function can be run, observed, invoked and spawned the same way.
 */
import type { ActorLogic, AnyActorRef, EventObject, Snapshot } from '../types.ts'

export interface TransitionSnapshot<TContext> extends Snapshot<undefined> {
  context: TContext
}

export function fromTransition<TContext, TEvent extends EventObject, TInput = any>(
  reducer: (context: TContext, event: TEvent, args: { self: AnyActorRef }) => TContext,
  initialContext: TContext | ((args: { input: TInput }) => TContext),
): ActorLogic<TransitionSnapshot<TContext>, TEvent, TInput> {
  return {
    getInitialSnapshot: (_scope, input) => ({
      status: 'active',
      output: undefined,
      error: undefined,
      context: typeof initialContext === 'function' ? (initialContext as (args: { input: TInput }) => TContext)({ input }) : initialContext,
    }),
    transition(snapshot, event, { self }) {
      if (event.type === 'xstate.stop') return { ...snapshot, status: 'stopped' }
      return { ...snapshot, context: reducer(snapshot.context, event, { self }) }
    },
  }
}
