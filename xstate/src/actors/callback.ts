/**
 * fromCallback: a long-lived side effect as an actor.
 *
 * The callback runs when the actor starts and may return a cleanup
 * function. It talks to its parent with `sendBack(event)` and hears from it
 * through `receive(listener)`. Think of an event listener, a WebSocket or an
 * interval: it lives as long as the state that invoked it, and the cleanup
 * runs when that state is exited.
 */
import type { ActorLogic, AnyActorRef, EventObject, Snapshot } from '../types.ts'
import type { ActorSystem } from '../system.ts'

export interface CallbackSnapshot<TInput> extends Snapshot<undefined> {
  input: TInput
}

export type CallbackActorLogic<TEvent extends EventObject, TInput = any> = ActorLogic<CallbackSnapshot<TInput>, TEvent, TInput>

export function fromCallback<TEvent extends EventObject = EventObject, TInput = any>(
  callback: (args: {
    input: TInput
    self: AnyActorRef
    system: ActorSystem
    sendBack: (event: EventObject) => void
    receive: (listener: (event: TEvent) => void) => void
    emit: (event: EventObject) => void
  }) => (() => void) | void,
): CallbackActorLogic<TEvent, TInput> {
  const instances = new WeakMap<AnyActorRef, { receivers: Set<(event: TEvent) => void>; dispose?: (() => void) | void }>()
  return {
    getInitialSnapshot: (_scope, input) => ({ status: 'active', output: undefined, error: undefined, input }),

    start(snapshot, { self, system, emit }) {
      const instance: { receivers: Set<(event: TEvent) => void>; dispose?: (() => void) | void } = { receivers: new Set() }
      instances.set(self, instance)
      instance.dispose = callback({
        input: snapshot.input,
        self,
        system,
        emit,
        sendBack: (event) => {
          if (self.getSnapshot().status === 'stopped' || !self.parent) return
          system._relay(self, self.parent, event)
        },
        receive: (listener) => instance.receivers.add(listener),
      })
    },

    transition(snapshot, event, { self }) {
      const instance = instances.get(self)
      if (event.type === 'xstate.stop') {
        if (typeof instance?.dispose === 'function') instance.dispose()
        return { ...snapshot, status: 'stopped' }
      }
      instance?.receivers.forEach((listener) => listener(event))
      return snapshot
    },
  }
}
