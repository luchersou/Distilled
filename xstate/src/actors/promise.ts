/**
 * fromPromise: async work as an actor.
 *
 * The promise starts when the actor starts. Its outcome does not change the
 * snapshot directly: it is sent back to the actor as an event, so even a
 * resolved promise goes through the mailbox like everything else. The
 * actor is then `done` (output: the value) or in `error`, and its parent
 * gets `xstate.done.actor.<id>` or `xstate.error.actor.<id>`, which is
 * what `invoke`'s `onDone` / `onError` listen to.
 *
 * Stopping the actor (leaving the invoking state) aborts the signal, and
 * a late result is ignored.
 */
import type { ActorLogic, AnyActorRef, EventObject, Snapshot } from '../types.ts'
import type { ActorSystem } from '../system.ts'

export interface PromiseSnapshot<TOutput, TInput> extends Snapshot<TOutput> {
  input: TInput
}

export type PromiseActorLogic<TOutput, TInput = any> = ActorLogic<PromiseSnapshot<TOutput, TInput>, EventObject, TInput>

export function fromPromise<TOutput, TInput = any>(
  create: (args: { input: TInput; self: AnyActorRef; system: ActorSystem; signal: AbortSignal; emit: (event: EventObject) => void }) => PromiseLike<TOutput>,
): PromiseActorLogic<TOutput, TInput> {
  const controllers = new WeakMap<AnyActorRef, AbortController>()
  return {
    getInitialSnapshot: (_scope, input) => ({ status: 'active', output: undefined, error: undefined, input }),

    start(snapshot, { self, system, emit }) {
      if (snapshot.status !== 'active') return
      const controller = new AbortController()
      controllers.set(self, controller)
      Promise.resolve(create({ input: snapshot.input, self, system, signal: controller.signal, emit })).then(
        (output) => {
          if (self.getSnapshot().status !== 'active') return
          system._relay(self, self, { type: 'xstate.promise.resolve', data: output } as EventObject)
        },
        (error) => {
          if (self.getSnapshot().status !== 'active') return
          system._relay(self, self, { type: 'xstate.promise.reject', data: error } as EventObject)
        },
      )
    },

    transition(snapshot, event, { self }) {
      if (snapshot.status !== 'active') return snapshot
      const data = (event as { data?: unknown }).data
      switch (event.type) {
        case 'xstate.promise.resolve':
          return { ...snapshot, status: 'done', output: data as TOutput }
        case 'xstate.promise.reject':
          return { ...snapshot, status: 'error', error: data }
        case 'xstate.stop':
          controllers.get(self)?.abort()
          return { ...snapshot, status: 'stopped' }
        default:
          return snapshot
      }
    },
  }
}
