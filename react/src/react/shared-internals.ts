/**
 * The seam between `react` and a renderer.
 *
 * `react` (this folder) defines elements and the hook *functions*, but has
 * no idea how to render. `useState` just forwards to `H`, the current
 * dispatcher. The reconciler sets `H` before calling a component and clears
 * it after, choosing the mount or the update implementation.
 *
 *   useState(0)  ──►  ReactSharedInternals.H.useState(0)
 *                        H = HooksDispatcherOnMount    first render of this fiber
 *                        H = HooksDispatcherOnUpdate   every later render
 *                        H = null                      outside a render: "Invalid hook call"
 *
 * That is why one `react` package works with react-dom, React Native and
 * the test renderer, and why two copies of `react` in one bundle break hooks.
 *
 * `T` is the current transition: set by `startTransition` while its scope
 * runs, so updates made inside it get a transition lane.
 */

export type BasicStateAction<S> = S | ((prev: S) => S)
export type Dispatch<A> = (action: A) => void

export interface Dispatcher {
  readContext<T>(context: ContextLike<T>): T
  useState<S>(initialState: S | (() => S)): [S, Dispatch<BasicStateAction<S>>]
  useReducer<S, I, A>(reducer: (s: S, a: A) => S, initialArg: I, init?: (i: I) => S): [S, Dispatch<A>]
  useEffect(create: () => (() => void) | void, deps?: readonly unknown[] | null): void
  useLayoutEffect(create: () => (() => void) | void, deps?: readonly unknown[] | null): void
  useMemo<T>(create: () => T, deps: readonly unknown[] | null): T
  useCallback<T>(callback: T, deps: readonly unknown[] | null): T
  useRef<T>(initialValue: T): { current: T }
  useContext<T>(context: ContextLike<T>): T
  useTransition(): [boolean, (callback: () => void) => void]
  useSyncExternalStore<T>(subscribe: (onChange: () => void) => () => void, getSnapshot: () => T): T
  useId(): string
}

/** What the dispatcher needs from a context object (see ./context.ts). */
export interface ContextLike<T> {
  _currentValue: T
}

export interface Transition {
  name?: string
}

export const ReactSharedInternals: {
  H: Dispatcher | null
  T: Transition | null
} = {
  H: null,
  T: null,
}
