/**
 * Knows whether the app is focused, and tells subscribers when it regains focus.
 *
 * "Refetch when the user comes back to the tab" is one of the library's
 * signature behaviors, yet the core must not depend on `window`: it also
 * runs in React Native, Node and tests. So the *source* of focus events is
 * pluggable (`setEventListener`); the browser version is only the default.
 */
import { Subscribable } from './subscribable.ts'

type SetFocused = (focused?: boolean) => void
type SetupFn = (setFocused: SetFocused) => (() => void) | undefined

const browserSetup: SetupFn = (onFocus) => {
  if (typeof window === 'undefined' || typeof document === 'undefined') return undefined
  const listener = () => onFocus()
  window.addEventListener('visibilitychange', listener, false)
  return () => window.removeEventListener('visibilitychange', listener)
}

export class FocusManager extends Subscribable<(focused: boolean) => void> {
  #focused: boolean | undefined
  #cleanup: (() => void) | undefined
  #setup: SetupFn = browserSetup

  protected override onSubscribe(): void {
    if (!this.#cleanup) this.setEventListener(this.#setup)
  }

  protected override onUnsubscribe(): void {
    if (!this.hasListeners()) {
      this.#cleanup?.()
      this.#cleanup = undefined
    }
  }

  /** Replaces the event source (e.g. React Native's AppState). */
  setEventListener(setup: SetupFn): void {
    this.#setup = setup
    this.#cleanup?.()
    this.#cleanup = setup((focused) => {
      if (typeof focused === 'boolean') this.setFocused(focused)
      else this.onFocus()
    })
  }

  /** Overrides the detected state; `undefined` goes back to detection. */
  setFocused(focused?: boolean): void {
    if (this.#focused === focused) return
    this.#focused = focused
    this.onFocus()
  }

  onFocus(): void {
    const focused = this.isFocused()
    this.listeners.forEach((listener) => listener(focused))
  }

  isFocused(): boolean {
    if (typeof this.#focused === 'boolean') return this.#focused
    return globalThis.document?.visibilityState !== 'hidden'
  }
}

export const focusManager = new FocusManager()
