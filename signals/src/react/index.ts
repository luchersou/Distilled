/**
 * The React adapter: a component render becomes the body of an effect.
 *
 *   function Counter() {
 *     useSignals()                 ─► effect._start(): evalContext = this component's effect
 *     return <p>{count.value}</p>  ─► the read adds an edge: count → component
 *   }                              ─► tracking ends (next component, layout effect or microtask)
 *
 *   count.value++ ─► the effect is notified ─► its _callback, replaced here, does not rerun
 *                    anything: it bumps a version and tells React, through
 *                    useSyncExternalStore, that this component must render again
 *
 * The core does the dependency tracking; React does the rendering. In the
 * original, a Babel/SWC transform inserts `useSignals()` into every
 * component (and wraps the body in try/finally so tracking ends exactly at
 * the end of the render). Without it, a component calls `useSignals()`
 * itself, as here.
 *
 * A signal can also be rendered directly, `<p>{count}</p>`. The signal then
 * poses as a React element of its own little component, so a change
 * re-renders that text alone, not the component around it.
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useSyncExternalStore, version, type ReactElement } from 'react'
import { computed, effect, Signal, signal, type Effect, type EffectOptions, type ReadonlySignal, type SignalOptions } from '../core/index.ts'

export interface EffectStore {
  readonly effect: Effect
  subscribe(onStoreChange: () => void): () => void
  getSnapshot(): number
  /** Starts tracking the render. */
  _start(): void
  /** Finishes tracking. */
  f(): void
  [Symbol.dispose](): void
}

/** The store whose render is being tracked now, if any. */
let currentStore: EffectStore | undefined

function createEffectStore(name?: string): EffectStore {
  let instance!: Effect
  let version = 0
  let onChangeNotifyReact: (() => void) | undefined
  let endEffect: (() => void) | undefined

  // An effect whose function runs once and reads nothing: we only want the
  // object, to open its tracking scope around each render.
  const dispose = effect(
    function (this: Effect) {
      instance = this
    },
    { name: name ?? 'Component' },
  )
  // When a signal this render read changes, ask React for a new render.
  instance._callback = () => {
    version = (version + 1) | 0
    onChangeNotifyReact?.()
  }

  return {
    effect: instance,
    subscribe(onStoreChange) {
      onChangeNotifyReact = onStoreChange
      return () => {
        // Unmount (or StrictMode's test unsubscribe): stop listening. The new
        // version makes React render again if it subscribes once more, and
        // that render starts the effect again.
        version = (version + 1) | 0
        onChangeNotifyReact = undefined
        dispose()
      }
    },
    getSnapshot: () => version,
    _start() {
      // Components render one after the other, never nested: whatever was
      // being tracked belongs to the previous component, so it is over.
      currentStore?.f()
      endEffect = instance._start()
      currentStore = this
    },
    f() {
      const end = endEffect
      endEffect = undefined
      if (!end) return
      end()
      if (currentStore === this) currentStore = undefined
    },
    [Symbol.dispose]() {
      this.f()
    },
  }
}

/** Ends tracking for the last component rendered, which no next component ends. */
function cleanupTrailingStore() {
  finalCleanup = undefined
  currentStore?.f()
}
let finalCleanup: Promise<void> | undefined
function ensureFinalCleanup() {
  finalCleanup ??= Promise.resolve().then(cleanupTrailingStore)
}

/**
 * Makes the calling component re-render when a signal it reads changes.
 * Returns the store; `using _ = useSignals()` ends tracking exactly at the
 * end of the scope, as the original's transform does with try/finally.
 */
export function useSignals(name?: string): EffectStore {
  ensureFinalCleanup()
  const storeRef = useRef<EffectStore>(null)
  storeRef.current ??= createEffectStore(name)
  const store = storeRef.current
  useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
  store._start()
  // Runs after the commit: by then no render is in progress.
  useLayoutEffect(cleanupTrailingStore)
  return store
}

// ── Signals as JSX children ──────────────────────────────────────────────────

/** The component a signal renders as: it reads the value, so only it re-renders. */
function SignalValue({ data }: { data: { value: unknown } }) {
  const store = useSignals('SignalValue')
  try {
    return data.value as ReactElement
  } finally {
    store.f()
  }
}

// React recognizes an element by `$$typeof` and renders `type(props)`. These
// properties make every signal (and computed) a valid element.
const reactElementType = Symbol.for(Number(version.split('.')[0]) >= 19 ? 'react.transitional.element' : 'react.element')
Object.defineProperties(Signal.prototype, {
  $$typeof: { configurable: true, value: reactElementType },
  type: { configurable: true, value: SignalValue },
  props: {
    configurable: true,
    get(this: Signal) {
      const s = this
      return {
        data: {
          get value() {
            return s.value
          },
        },
      }
    },
  },
  ref: { configurable: true, value: null },
})

declare module '../core/signal.ts' {
  // So TypeScript accepts `{count}` as a child.
  interface Signal extends ReactElement {}
  interface ReadonlySignal extends ReactElement {}
}

// ── Hooks that create signals owned by a component ──────────────────────────

/** A signal created once per component instance. */
export function useSignal<T>(value: T, options?: SignalOptions<T>): Signal<T>
export function useSignal<T = undefined>(): Signal<T | undefined>
export function useSignal<T>(value?: T, options?: SignalOptions<T>) {
  return useMemo(() => signal<T | undefined>(value, options as SignalOptions<T | undefined>), [])
}

/** A computed created once; it always calls the latest `compute` passed in. */
export function useComputed<T>(compute: () => T, options?: SignalOptions<T>): ReadonlySignal<T> {
  const latest = useRef(compute)
  latest.current = compute
  return useMemo(() => computed<T>(() => latest.current(), options), [])
}

/** An effect that lives as long as the component, running the latest callback. */
export function useSignalEffect(callback: () => void | (() => void), options?: EffectOptions): void {
  const latest = useRef(callback)
  latest.current = callback
  useEffect(() => effect(() => latest.current(), options), [])
}

export * from '../core/index.ts'
