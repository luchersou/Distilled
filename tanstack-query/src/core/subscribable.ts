/**
 * The base of everything observable in the library (caches, observers,
 * focus/online managers). The useful part is the pair of hooks: a subclass
 * learns when its *first* listener arrives and its *last* one leaves. That
 * is how an observer knows a component mounted (start fetching, start
 * timers) or unmounted (stop timers, let the query be garbage collected).
 */
export class Subscribable<TListener extends (...args: any[]) => void> {
  protected readonly listeners = new Set<TListener>()

  subscribe(listener: TListener): () => void {
    this.listeners.add(listener)
    this.onSubscribe()
    return () => {
      this.listeners.delete(listener)
      this.onUnsubscribe()
    }
  }

  hasListeners(): boolean {
    return this.listeners.size > 0
  }

  protected onSubscribe(): void {}

  protected onUnsubscribe(): void {}
}
