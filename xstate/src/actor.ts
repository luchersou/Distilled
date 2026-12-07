/**
 * Actor: a running instance of some logic.
 *
 * Logic is pure (snapshot + event → snapshot). The actor adds what pure
 * logic cannot have: identity, a mailbox, the current snapshot, observers,
 * timers, children and a parent.
 *
 *   send(event) ──► mailbox ──► logic.transition(snapshot, event, scope)
 *                                   │ actions run during the transition
 *                                   ▼
 *                     update: store snapshot → deferred effects → observers
 *                                   │
 *               done?  → tell the parent: xstate.done.actor.<id>
 *               error? → tell the parent: xstate.error.actor.<id>
 *
 * The mailbox handles one event at a time, to the end. An event sent while
 * another is being handled (by an action, a child, an observer) waits its
 * turn. This is the actor-model guarantee: an actor's state is only ever
 * touched by the actor itself, one message after the other.
 */
import { ActorSystem } from './system.ts'
import type {
  ActorScope,
  AnyActorLogic,
  AnyActorRef,
  EventFrom,
  EventObject,
  InputFrom,
  Observer,
  SnapshotFrom,
  Subscription,
} from './types.ts'

export interface ActorOptions<TLogic extends AnyActorLogic> {
  id?: string | undefined
  /** Register in the system under this name: `system.get(systemId)`. */
  systemId?: string | undefined
  input?: InputFrom<TLogic>
  parent?: AnyActorRef
  /** Send `xstate.snapshot.<id>` to the parent on every snapshot (invoke's `onSnapshot`). */
  syncSnapshot?: boolean
  logger?: (...args: unknown[]) => void
}

/** One event at a time, each handled to completion before the next. */
class Mailbox<T> {
  readonly #process: (item: T) => void
  #queue: T[] = []
  #active = false
  #processing = false

  constructor(process: (item: T) => void) {
    this.#process = process
  }

  start(): void {
    this.#active = true
    this.#flush()
  }

  stop(): void {
    this.#active = false
    this.#queue = []
  }

  clear(): void {
    this.#queue = []
  }

  enqueue(item: T): void {
    this.#queue.push(item)
    this.#flush()
  }

  #flush(): void {
    if (!this.#active || this.#processing) return
    this.#processing = true
    try {
      while (this.#active && this.#queue.length > 0) this.#process(this.#queue.shift()!)
    } finally {
      this.#processing = false
    }
  }
}

export class Actor<TLogic extends AnyActorLogic> {
  readonly id: string
  readonly sessionId: string
  readonly system: ActorSystem
  readonly logic: TLogic
  readonly parent: AnyActorRef | undefined

  readonly #options: ActorOptions<TLogic>
  readonly #scope: ActorScope
  readonly #mailbox = new Mailbox<EventObject>((event) => this.#process(event))
  readonly #observers = new Set<Observer<SnapshotFrom<TLogic>>>()
  readonly #emitted = new Map<string, Set<(event: any) => void>>()
  /** Effects waiting for the next snapshot to be stored. */
  #deferred: Array<() => void> = []
  #snapshot: SnapshotFrom<TLogic>
  #status: 'not-started' | 'running' | 'stopped' = 'not-started'

  constructor(logic: TLogic, options: ActorOptions<TLogic> = {}) {
    this.logic = logic
    this.#options = options
    this.parent = options.parent
    this.system = options.parent?.system ?? new ActorSystem()
    this.sessionId = this.system._nextSessionId()
    this.id = options.id ?? this.sessionId
    if (options.systemId !== undefined) this.system._register(options.systemId, this)

    this.#scope = {
      self: this,
      id: this.id,
      system: this.system,
      logger: options.logger ?? console.log,
      defer: (fn) => this.#deferred.push(fn),
      // A running actor executes each action as the transition reaches it.
      // Before `start()`, effects wait: nobody is listening yet.
      actionExecutor: (action) => {
        if (!action.exec) return
        if (this.#status === 'running') action.exec()
        else this.#deferred.push(action.exec)
      },
      emit: (event) => {
        for (const type of [event.type, '*']) this.#emitted.get(type)?.forEach((handler) => handler(event))
      },
    }

    try {
      this.#snapshot = logic.getInitialSnapshot(this.#scope, options.input)
    } catch (error) {
      this.#snapshot = { status: 'error', error } as SnapshotFrom<TLogic>
    }
  }

  get status(): 'not-started' | 'running' | 'stopped' {
    return this.#status
  }

  getSnapshot(): SnapshotFrom<TLogic> {
    return this.#snapshot
  }

  start(): this {
    if (this.#status === 'running') return this
    this.#status = 'running'

    if (this.#options.syncSnapshot && this.parent) {
      const parent = this.parent
      this.subscribe({
        next: (snapshot) => {
          if (snapshot.status === 'active') this.system._relay(this, parent, { type: `xstate.snapshot.${this.id}`, snapshot } as EventObject)
        },
        error: () => {},
      })
    }

    const snapshot = this.#snapshot
    if (snapshot.status === 'done') {
      this.#update(snapshot)
      return this
    }
    if (snapshot.status === 'error') {
      this.#error(snapshot.error)
      return this
    }
    try {
      this.logic.start?.(snapshot, this.#scope)
    } catch (error) {
      this.#snapshot = { ...snapshot, status: 'error', error }
      this.#error(error)
      return this
    }
    this.#update(this.#snapshot) // runs the initial entry actions, then notifies
    this.#mailbox.start()
    return this
  }

  send(event: EventFrom<TLogic>): void {
    this.system._relay(undefined, this, event)
  }

  /** Called by the system to deliver an event. */
  _send(event: EventObject): void {
    if (this.#status === 'stopped') return
    this.#mailbox.enqueue(event)
  }

  #process(event: EventObject): void {
    let next: SnapshotFrom<TLogic>
    try {
      next = this.logic.transition(this.#snapshot, event, this.#scope)
    } catch (error) {
      this.#deferred = []
      this.#snapshot = { ...this.#snapshot, status: 'error', error }
      this.#error(error)
      return
    }
    this.#update(next)
    if (event.type === 'xstate.stop') {
      this.#stopProcedure()
      this.#complete()
    }
  }

  #update(snapshot: SnapshotFrom<TLogic>): void {
    this.#snapshot = snapshot
    // Deferred effects see the new snapshot: e.g. a child started here can
    // already find its parent in the target state.
    let fn: (() => void) | undefined
    while ((fn = this.#deferred.shift())) {
      try {
        fn()
      } catch (error) {
        this.#deferred = []
        this.#snapshot = { ...snapshot, status: 'error', error }
      }
    }

    switch (this.#snapshot.status) {
      case 'active':
        this.#notify(snapshot)
        break
      case 'done':
        this.#notify(snapshot)
        this.#stopProcedure()
        this.#complete()
        if (this.parent) {
          this.system._relay(this, this.parent, { type: `xstate.done.actor.${this.id}`, output: this.#snapshot.output, actorId: this.id } as EventObject)
        }
        break
      case 'error':
        this.#error(this.#snapshot.error)
        break
    }
  }

  #notify(snapshot: SnapshotFrom<TLogic>): void {
    for (const observer of [...this.#observers]) {
      try {
        observer.next?.(snapshot)
      } catch (error) {
        reportUnhandledError(error)
      }
    }
  }

  #complete(): void {
    for (const observer of [...this.#observers]) observer.complete?.()
    this.#observers.clear()
  }

  /** Errors go to observers' `error`, and to the parent as an event. Unhandled ones are thrown. */
  #error(error: unknown): void {
    this.#stopProcedure()
    const observers = [...this.#observers]
    this.#observers.clear()
    if (observers.length === 0) {
      if (!this.parent) reportUnhandledError(error)
    } else {
      let unhandled = false
      for (const observer of observers) {
        if (observer.error) observer.error(error)
        else unhandled = true
      }
      if (unhandled) reportUnhandledError(error)
    }
    if (this.parent) {
      this.system._relay(this, this.parent, { type: `xstate.error.actor.${this.id}`, error, actorId: this.id } as EventObject)
    }
  }

  /** Stops the actor. Its logic gets `xstate.stop` (a machine stops its children), then the mailbox closes. */
  stop(): this {
    if (this.#status === 'stopped') return this
    this.#mailbox.clear()
    if (this.#status === 'not-started') {
      this.#status = 'stopped'
      this.system._unregister(this)
      return this
    }
    this.#mailbox.enqueue({ type: 'xstate.stop' })
    return this
  }

  #stopProcedure(): void {
    if (this.#status !== 'running') return
    this.system.scheduler.cancelAll(this)
    this.#mailbox.stop()
    this.#status = 'stopped'
    this.system._unregister(this)
  }

  subscribe(observerOrNext: Observer<SnapshotFrom<TLogic>> | ((snapshot: SnapshotFrom<TLogic>) => void)): Subscription {
    const observer = typeof observerOrNext === 'function' ? { next: observerOrNext } : observerOrNext
    if (this.#status === 'stopped') {
      observer.complete?.()
      return { unsubscribe: () => {} }
    }
    this.#observers.add(observer)
    return { unsubscribe: () => this.#observers.delete(observer) }
  }

  /** Listens to events the logic emits with `emit(...)`. `'*'` hears them all. */
  on<TEvent extends EventObject = EventObject>(type: string, handler: (event: TEvent) => void): Subscription {
    if (!this.#emitted.has(type)) this.#emitted.set(type, new Set())
    this.#emitted.get(type)!.add(handler)
    return { unsubscribe: () => this.#emitted.get(type)?.delete(handler) }
  }
}

export function createActor<TLogic extends AnyActorLogic>(logic: TLogic, options?: ActorOptions<TLogic>): Actor<TLogic> {
  return new Actor(logic, options)
}

/** Like an uncaught exception: thrown outside the current call stack, so it cannot be swallowed by accident. */
function reportUnhandledError(error: unknown): void {
  setTimeout(() => {
    throw error
  })
}
