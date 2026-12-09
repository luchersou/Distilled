/**
 * Effect: a function that runs now, and again whenever what it read changes.
 *
 * It is a target like a computed, with two differences: it is eager (it
 * runs on its own, at the end of the batch that changed its inputs), and
 * it produces no value, only side effects. It may return a cleanup, run
 * before the next run and on dispose.
 *
 *   effect(fn) ──► _callback: _start ─► cleanup ─► prepareSources ─► evalContext = this
 *                                        fn() reads signals: addDependency
 *                             endEffect: cleanupSources ─► restore context ─► endBatch
 *
 * `_start` / `endEffect` are separate on purpose: an adapter can make a
 * React render the body of an effect, starting it before the component
 * function and ending it after (see react/index.ts).
 */
import { batchState, endBatch, startBatch } from './batch.ts'
import { cleanupSources, DISPOSED, NOTIFIED, prepareSources, RUNNING, runtime, TRACKING, type Node, type Target } from './graph.ts'

export type EffectFn = ((this: Effect) => void | (() => void)) | (() => void | (() => void))

export interface EffectOptions {
  name?: string
}

export class Effect {
  /** @internal */ _fn: EffectFn | undefined
  /** @internal */ _cleanup: (() => void) | undefined = undefined
  /** @internal */ _sources: Node | undefined = undefined
  /** @internal Next effect in the batch queue. */ _nextBatchedEffect: Effect | undefined = undefined
  /** @internal Effects always listen to their sources. */ _flags = TRACKING
  name: string | undefined

  constructor(fn: EffectFn, options?: EffectOptions) {
    this._fn = fn
    this.name = options?.name
    runtime.capturedEffects?.push(this)
  }

  /** @internal Runs the effect once. Adapters replace it to do something else when notified. */
  _callback(): void {
    const finish = this._start()
    try {
      if (this._flags & DISPOSED || this._fn === undefined) return
      const cleanup = this._fn.call(this)
      if (typeof cleanup === 'function') this._cleanup = cleanup
    } finally {
      finish()
    }
  }

  /** @internal Opens a tracking scope; the function it returns closes it. */
  _start(): () => void {
    if (this._flags & RUNNING) throw new Error('Cycle detected')
    this._flags |= RUNNING
    this._flags &= ~DISPOSED
    cleanupEffect(this)
    prepareSources(this)
    // Writes made by the effect are batched until it finishes.
    startBatch()
    const prevContext = runtime.evalContext
    runtime.evalContext = this
    return () => endEffect(this, prevContext)
  }

  /** @internal A source changed: queue for the end of the batch (once). */
  _notify(): void {
    if (!(this._flags & NOTIFIED)) {
      this._flags |= NOTIFIED
      this._nextBatchedEffect = batchState.batchedEffect
      batchState.batchedEffect = this
    }
  }

  /** @internal */
  _dispose(): void {
    this._fn = undefined
    this._flags |= DISPOSED
    // Disposed from inside its own run: finish the run first (endEffect does it).
    if (!(this._flags & RUNNING)) disposeEffect(this)
  }

  dispose(): void {
    this._dispose()
  }
}

function endEffect(effect: Effect, prevContext: Target | undefined): void {
  if (runtime.evalContext !== effect) throw new Error('Out-of-order effect')
  cleanupSources(effect)
  runtime.evalContext = prevContext
  effect._flags &= ~RUNNING
  try {
    if (effect._flags & DISPOSED) disposeEffect(effect)
  } finally {
    endBatch()
  }
}

/** Runs the cleanup the last run returned, outside any tracking scope. */
function cleanupEffect(effect: Effect): void {
  const cleanup = effect._cleanup
  effect._cleanup = undefined
  if (typeof cleanup !== 'function') return
  startBatch()
  const prevContext = runtime.evalContext
  runtime.evalContext = undefined
  try {
    cleanup()
  } catch (err) {
    // A failing cleanup stops the effect for good.
    effect._fn = undefined
    effect._flags &= ~RUNNING
    effect._flags |= DISPOSED
    disposeEffect(effect)
    throw err
  } finally {
    runtime.evalContext = prevContext
    endBatch()
  }
}

export function disposeEffect(effect: Effect): void {
  for (let node = effect._sources; node !== undefined; node = node._nextSource) {
    node._source._unsubscribe(node)
  }
  effect._sources = undefined
  cleanupEffect(effect)
}

export type DisposeFn = (() => void) & { [Symbol.dispose]: () => void }

/** Runs `fn` now and whenever a signal it read changes. Returns a dispose function (also `using`-able). */
export function effect(fn: EffectFn, options?: EffectOptions): DisposeFn {
  const instance = new Effect(fn, options)
  try {
    instance._callback()
  } catch (err) {
    instance._dispose()
    throw err
  }
  const dispose = instance._dispose.bind(instance) as DisposeFn
  dispose[Symbol.dispose] = dispose
  return dispose
}
