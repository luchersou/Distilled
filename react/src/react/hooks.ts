/**
 * The public hooks. Each one is a single line: ask for the current
 * dispatcher and forward. The real implementation is in
 * src/reconciler/hooks.ts; see ./shared-internals.ts for why.
 */
import type { Context } from './context.ts'
import {
  ReactSharedInternals,
  type BasicStateAction,
  type Dispatch,
  type Dispatcher,
} from './shared-internals.ts'

function resolveDispatcher(): Dispatcher {
  const dispatcher = ReactSharedInternals.H
  if (dispatcher === null) {
    throw new Error(
      'Invalid hook call. Hooks can only be called inside of the body of a function component.',
    )
  }
  return dispatcher
}

type EffectCallback = () => (() => void) | void
type Deps = readonly unknown[]

export function useState<S>(initialState: S | (() => S)): [S, Dispatch<BasicStateAction<S>>]
export function useState<S = undefined>(): [S | undefined, Dispatch<BasicStateAction<S | undefined>>]
export function useState<S>(initialState?: S | (() => S)) {
  return resolveDispatcher().useState(initialState)
}

export function useReducer<S, A>(reducer: (state: S, action: A) => S, initialState: S): [S, Dispatch<A>]
export function useReducer<S, I, A>(
  reducer: (state: S, action: A) => S,
  initialArg: I,
  init: (arg: I) => S,
): [S, Dispatch<A>]
export function useReducer(reducer: any, initialArg: any, init?: any) {
  return resolveDispatcher().useReducer(reducer, initialArg, init)
}

/** Runs after the screen updated (passive): data fetching, subscriptions, logging. */
export function useEffect(create: EffectCallback, deps?: Deps | null): void {
  resolveDispatcher().useEffect(create, deps)
}

/** Runs right after the DOM changed, before the browser paints: measuring, focusing. */
export function useLayoutEffect(create: EffectCallback, deps?: Deps | null): void {
  resolveDispatcher().useLayoutEffect(create, deps)
}

export function useMemo<T>(create: () => T, deps: Deps | null): T {
  return resolveDispatcher().useMemo(create, deps)
}

export function useCallback<T extends Function>(callback: T, deps: Deps | null): T {
  return resolveDispatcher().useCallback(callback, deps)
}

export function useRef<T>(initialValue: T): { current: T } {
  return resolveDispatcher().useRef(initialValue)
}

export function useContext<T>(context: Context<T>): T {
  return resolveDispatcher().useContext(context)
}

/** `[isPending, startTransition]`: like `startTransition`, plus a flag while it renders. */
export function useTransition(): [boolean, (callback: () => void) => void] {
  return resolveDispatcher().useTransition()
}

/** Reads an external store and re-renders when it changes, without tearing. */
export function useSyncExternalStore<T>(
  subscribe: (onStoreChange: () => void) => () => void,
  getSnapshot: () => T,
): T {
  return resolveDispatcher().useSyncExternalStore(subscribe, getSnapshot)
}

/** A string unique to this component instance, stable across renders. */
export function useId(): string {
  return resolveDispatcher().useId()
}
