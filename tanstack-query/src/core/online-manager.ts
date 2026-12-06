/**
 * Knows whether the device is online. Fetches started while offline are
 * *paused* instead of failing, and resumed when the connection returns
 * (see the Retryer). Like the FocusManager, the event source is pluggable.
 */
import { Subscribable } from './subscribable.ts'

type SetupFn = (setOnline: (online: boolean) => void) => (() => void) | undefined

const browserSetup: SetupFn = (setOnline) => {
  if (typeof window === 'undefined') return undefined
  const onOnline = () => setOnline(true)
  const onOffline = () => setOnline(false)
  window.addEventListener('online', onOnline, false)
  window.addEventListener('offline', onOffline, false)
  return () => {
    window.removeEventListener('online', onOnline)
    window.removeEventListener('offline', onOffline)
  }
}

export class OnlineManager extends Subscribable<(online: boolean) => void> {
  #online = true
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

  setEventListener(setup: SetupFn): void {
    this.#setup = setup
    this.#cleanup?.()
    this.#cleanup = setup((online) => this.setOnline(online))
  }

  setOnline(online: boolean): void {
    if (this.#online === online) return
    this.#online = online
    this.listeners.forEach((listener) => listener(online))
  }

  isOnline(): boolean {
    return this.#online
  }
}

export const onlineManager = new OnlineManager()
