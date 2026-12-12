/**
 * Context, memo and transitions: the remaining public building blocks.
 *
 * A context object is a *slot*: `_currentValue` holds the value for the
 * part of the tree being rendered right now. The reconciler pushes a new
 * value when it enters a provider and pops it when it leaves (a stack, see
 * src/reconciler/context.ts), so a component reading the slot gets the
 * nearest provider's value without walking up the tree.
 *
 * As in React 19, the context object is itself the provider:
 * `<ThemeContext value="dark">`. `ThemeContext.Provider` is the same object.
 */
import {
  REACT_CONTEXT_TYPE,
  REACT_MEMO_TYPE,
  type ExoticComponent,
  type FunctionComponent,
  type ReactNode,
} from './element.ts'
import { ReactSharedInternals } from './shared-internals.ts'

export interface Context<T> extends ExoticComponent<{ value: T; children?: ReactNode }> {
  _currentValue: T
  Provider: Context<T>
  displayName?: string
}

export function createContext<T>(defaultValue: T): Context<T> {
  const context = {
    $$typeof: REACT_CONTEXT_TYPE,
    // The value seen by a component with no provider above it.
    _currentValue: defaultValue,
  } as unknown as Context<T>
  context.Provider = context
  return context
}

export interface MemoComponent<P> extends ExoticComponent<P> {
  type: FunctionComponent<P>
  compare: ((prev: P, next: P) => boolean) | null
}

/**
 * Skips re-rendering `type` when its props are shallowly equal to last
 * time (or when `compare(prev, next)` says so). Its own state updates and
 * context changes still re-render it.
 */
export function memo<P>(
  type: FunctionComponent<P>,
  compare?: (prev: P, next: P) => boolean,
): MemoComponent<P> {
  return { $$typeof: REACT_MEMO_TYPE, type, compare: compare ?? null } as unknown as MemoComponent<P>
}

/**
 * Updates made inside `scope` are transitions: they render in a transition
 * lane, in slices, and anything more urgent interrupts them.
 */
export function startTransition(scope: () => void): void {
  const prev = ReactSharedInternals.T
  ReactSharedInternals.T = {}
  try {
    scope()
  } finally {
    ReactSharedInternals.T = prev
  }
}
