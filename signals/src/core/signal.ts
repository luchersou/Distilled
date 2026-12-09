/**
 * Signal: a value with a version and a list of targets.
 *
 *   read  .value   register an edge from whatever is running to this signal
 *   write .value=  if different: bump the version, notify each target, flush effects
 *
 * A plain signal is always up to date, so `_refresh` has nothing to do. A
 * computed is a signal that overrides `_refresh`, `_subscribe` and
 * `_unsubscribe` (see computed.ts); everything else reads both the same way.
 *
 * The original writes these classes as ES5 prototypes for a smaller bundle.
 * Here they are plain classes; the fields and methods are the same.
 */
import { batchState, endBatch, recordBatchSnapshot, startBatch } from './batch.ts'
import { effect } from './effect.ts'
import { addDependency, runtime, untracked, type Node } from './graph.ts'

/** Recognizes signals made by another copy of the library, too. */
const BRAND_SYMBOL = Symbol.for('preact-signals')

export interface SignalOptions<T = any> {
  /** Called when the signal gets its first subscriber: start a resource. */
  watched?: (this: Signal<T>) => void
  /** Called when it loses its last one: stop it. */
  unwatched?: (this: Signal<T>) => void
  name?: string
}

export class Signal<T = any> {
  /** @internal */ _value: unknown
  /** @internal Bumped on every change. Never negative: -1 is a node marker. */ _version = 0
  /** @internal The edge to the target being evaluated, if any (see graph.ts). */ _node: Node | undefined = undefined
  /** @internal Head of the list of edges to targets. */ _targets: Node | undefined = undefined
  /** @internal */ _batchSnapshotVersion = 0
  /** @internal */ _watched: ((this: Signal<T>) => void) | undefined
  /** @internal */ _unwatched: ((this: Signal<T>) => void) | undefined
  name: string | undefined
  readonly brand: typeof BRAND_SYMBOL = BRAND_SYMBOL

  constructor(value?: T, options?: SignalOptions<T>) {
    this._value = value
    this._watched = options?.watched
    this._unwatched = options?.unwatched
    this.name = options?.name
  }

  /** @internal Brings the value up to date. False if that is impossible (a cycle). */
  _refresh(): boolean {
    return true
  }

  /** @internal Adds an edge to the targets list (at the head: order does not matter here). */
  _subscribe(node: Node): void {
    const targets = this._targets
    if (targets !== node && node._prevTarget === undefined) {
      node._nextTarget = targets
      this._targets = node
      if (targets !== undefined) targets._prevTarget = node
      else untracked(() => this._watched?.call(this))
    }
  }

  /** @internal */
  _unsubscribe(node: Node): void {
    if (this._targets === undefined) return
    const prev = node._prevTarget
    const next = node._nextTarget
    if (prev !== undefined) {
      prev._nextTarget = next
      node._prevTarget = undefined
    }
    if (next !== undefined) {
      next._prevTarget = prev
      node._nextTarget = undefined
    }
    if (node === this._targets) {
      this._targets = next
      if (next === undefined) untracked(() => this._unwatched?.call(this))
    }
  }

  get value(): T {
    const node = addDependency(this)
    if (node !== undefined) node._version = this._version
    return this._value as T
  }

  set value(value: T) {
    if (value === this._value) return
    // An effect that writes what it reads would notify itself forever.
    if (batchState.iteration > 100) throw new Error('Cycle detected')

    recordBatchSnapshot(this)
    this._value = value
    this._version++
    runtime.globalVersion++

    // Push: mark everything downstream and queue effects. The batch's end runs them.
    startBatch()
    try {
      for (let node = this._targets; node !== undefined; node = node._nextTarget) {
        node._target._notify()
      }
    } finally {
      endBatch()
    }
  }

  /** Reads without subscribing. */
  peek(): T {
    return untracked(() => this.value)
  }

  /** Runs `fn` now and on every change; returns an unsubscribe function. */
  subscribe(fn: (value: T) => void): () => void {
    return effect(
      () => {
        const value = this.value
        untracked(() => fn(value)) // only `value` is a dependency, not what `fn` reads
      },
      { name: 'sub' },
    )
  }

  valueOf(): T {
    return this.value
  }

  toString(): string {
    return `${this.value}`
  }

  toJSON(): T {
    return this.value
  }
}

export interface ReadonlySignal<T = any> {
  readonly value: T
  peek(): T
  subscribe(fn: (value: T) => void): () => void
  valueOf(): T
  toString(): string
  toJSON(): T
  readonly brand: typeof BRAND_SYMBOL
}

export function signal<T>(value: T, options?: SignalOptions<T>): Signal<T>
export function signal<T = undefined>(): Signal<T | undefined>
export function signal<T>(value?: T, options?: SignalOptions<T>): Signal<T> {
  return new Signal(value, options)
}
