/**
 * The actor system: what a root actor and all its descendants share.
 *
 * Every message between actors goes through `_relay`, and every delayed
 * message through the scheduler. Keeping timers here, keyed by the sending
 * actor, is what lets a stopping actor cancel all of its pending delayed
 * events (`after` transitions included) in one call: when a state is left
 * or an actor stops, its timers must not fire into the void.
 *
 * Actors can also register under a `systemId`, so that any actor of the
 * system can find them with `system.get(id)`, not just their parent.
 */
import type { AnyActorRef, EventObject } from './types.ts'

export class ActorSystem {
  readonly #keyed = new Map<string, AnyActorRef>()
  readonly #timers = new Map<string, ReturnType<typeof setTimeout>>()
  #sessionCounter = 0

  readonly scheduler = {
    /** Delivers `event` to `target` after `delay` ms, unless cancelled first. */
    schedule: (source: AnyActorRef, target: AnyActorRef, event: EventObject, delay: number, id = randomId()): void => {
      const key = `${source.sessionId}.${id}`
      clearTimeout(this.#timers.get(key))
      this.#timers.set(
        key,
        setTimeout(() => {
          this.#timers.delete(key)
          this._relay(source, target, event)
        }, delay),
      )
    },
    cancel: (source: AnyActorRef, id: string): void => {
      const key = `${source.sessionId}.${id}`
      clearTimeout(this.#timers.get(key))
      this.#timers.delete(key)
    },
    cancelAll: (source: AnyActorRef): void => {
      for (const key of [...this.#timers.keys()]) {
        if (key.startsWith(`${source.sessionId}.`)) {
          clearTimeout(this.#timers.get(key))
          this.#timers.delete(key)
        }
      }
    },
  }

  /** How many delayed events are waiting. */
  get scheduledCount(): number {
    return this.#timers.size
  }

  _nextSessionId(): string {
    return `x:${this.#sessionCounter++}`
  }

  _register(systemId: string, actor: AnyActorRef): void {
    if (this.#keyed.has(systemId)) throw new Error(`Actor with system ID '${systemId}' already exists.`)
    this.#keyed.set(systemId, actor)
  }

  _unregister(actor: AnyActorRef): void {
    for (const [systemId, registered] of this.#keyed) {
      if (registered === actor) this.#keyed.delete(systemId)
    }
  }

  get<T extends AnyActorRef = AnyActorRef>(systemId: string): T | undefined {
    return this.#keyed.get(systemId) as T | undefined
  }

  /** Every message between actors passes here. */
  _relay(_source: AnyActorRef | undefined, target: AnyActorRef, event: EventObject): void {
    target._send(event)
  }
}

function randomId(): string {
  return Math.random().toString(36).slice(2, 10)
}
