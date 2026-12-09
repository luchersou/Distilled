/**
 * Computed: a signal whose value is a function of other signals. It is
 * both a source (others read it) and a target (it reads others).
 *
 * Lazy: nothing runs until `.value` is read, and a computed nobody reads
 * never runs at all.
 *
 * Cached: it recomputes only if an input really changed. Checking is cheap
 * and happens in order of cost:
 *
 *   1. subscribed and not OUTDATED   nobody notified it: the value is current
 *   2. globalVersion unchanged       no signal anywhere was written since last time
 *   3. needsToRecompute              compare each input's version with the one it saw
 *   4. run the function              and bump the version only if the result differs
 *
 * Step 4's "only if it differs" is what cuts propagation: when
 * `isEven = computed(() => n.value % 2 === 0)` stays `true`, nothing that
 * reads `isEven` reruns.
 *
 * Its subscriptions are lazy too. A computed listens to its sources only
 * while something listens to it (TRACKING). Without listeners it keeps no
 * edges in its sources' target lists, and can be garbage collected.
 */
import {
  cleanupSources,
  HAS_ERROR,
  needsToRecompute,
  NOTIFIED,
  OUTDATED,
  prepareSources,
  RUNNING,
  runtime,
  TRACKING,
  addDependency,
  type Node,
} from './graph.ts'
import { Signal, type ReadonlySignal, type SignalOptions } from './signal.ts'

export class Computed<T = any> extends Signal<T> {
  /** @internal */ _fn: () => T
  /** @internal Tail of the list of edges to sources (head after a run). */ _sources: Node | undefined = undefined
  /** @internal The globalVersion at the last refresh. */ _globalVersion: number
  /** @internal */ _flags = OUTDATED

  constructor(fn: () => T, options?: SignalOptions<T>) {
    super(undefined, options)
    this._fn = fn
    this._globalVersion = runtime.globalVersion - 1
  }

  override _refresh(): boolean {
    this._flags &= ~NOTIFIED
    if (this._flags & RUNNING) return false

    // 1. Subscribed and not notified: nothing upstream changed.
    if ((this._flags & (OUTDATED | TRACKING)) === TRACKING) return true
    this._flags &= ~OUTDATED

    // 2. Not a single write since the last check.
    if (this._globalVersion === runtime.globalVersion) return true
    this._globalVersion = runtime.globalVersion

    // 3. Look at the inputs (RUNNING first, so a cycle through them is noticed).
    this._flags |= RUNNING
    if (this._version > 0 && !needsToRecompute(this)) {
      this._flags &= ~RUNNING
      return true
    }

    // 4. Recompute, collecting the dependencies anew.
    const prevContext = runtime.evalContext
    try {
      prepareSources(this)
      runtime.evalContext = this
      const value = this._fn()
      if (this._flags & HAS_ERROR || this._value !== value || this._version === 0) {
        this._value = value
        this._flags &= ~HAS_ERROR
        this._version++
      }
    } catch (err) {
      // The error is the value: cached, and rethrown to every reader until an input changes.
      this._value = err
      this._flags |= HAS_ERROR
      this._version++
    }
    runtime.evalContext = prevContext
    cleanupSources(this)
    this._flags &= ~RUNNING
    return true
  }

  override _subscribe(node: Node): void {
    if (this._targets === undefined) {
      // First listener: start listening upstream, and assume we may be stale.
      this._flags |= OUTDATED | TRACKING
      for (let source = this._sources; source !== undefined; source = source._nextSource) {
        source._source._subscribe(source)
      }
    }
    super._subscribe(node)
  }

  override _unsubscribe(node: Node): void {
    if (this._targets === undefined) return
    super._unsubscribe(node)
    if (this._targets === undefined) {
      // Last listener gone: stop listening upstream.
      this._flags &= ~TRACKING
      for (let source = this._sources; source !== undefined; source = source._nextSource) {
        source._source._unsubscribe(source)
      }
    }
  }

  /** @internal A source changed: mark, and pass the word on. Nothing is computed here. */
  _notify(): void {
    if (!(this._flags & NOTIFIED)) {
      this._flags |= OUTDATED | NOTIFIED
      for (let node = this._targets; node !== undefined; node = node._nextTarget) {
        node._target._notify()
      }
    }
  }

  // A getter without a setter: writing to a computed throws.
  override get value(): T {
    if (this._flags & RUNNING) throw new Error('Cycle detected')
    const node = addDependency(this)
    this._refresh()
    if (node !== undefined) node._version = this._version
    if (this._flags & HAS_ERROR) throw this._value
    return this._value as T
  }
}

export function computed<T>(fn: () => T, options?: SignalOptions<T>): ReadonlySignal<T> {
  return new Computed(fn, options)
}
