/**
 * Garbage collection for cache entries.
 *
 * A query stays in the cache after the last component using it unmounts,
 * so navigating back shows data instantly. But keeping everything forever
 * would leak memory. So when an entry loses its last observer, a `gcTime`
 * timer starts (5 minutes by default); if nobody subscribes again before it
 * fires, the entry removes itself from its cache.
 */

export const DEFAULT_GC_TIME = 5 * 60 * 1000

export abstract class Removable {
  gcTime = 0
  #gcTimeout: ReturnType<typeof setTimeout> | undefined

  destroy(): void {
    this.clearGcTimeout()
  }

  protected scheduleGc(): void {
    this.clearGcTimeout()
    if (Number.isFinite(this.gcTime)) {
      this.#gcTimeout = setTimeout(() => this.optionalRemove(), this.gcTime)
    }
  }

  /** Different observers may ask for different gcTimes; the longest one wins. */
  protected updateGcTime(gcTime: number | undefined): void {
    this.gcTime = Math.max(this.gcTime, gcTime ?? DEFAULT_GC_TIME)
  }

  protected clearGcTimeout(): void {
    clearTimeout(this.#gcTimeout)
    this.#gcTimeout = undefined
  }

  /** Removes the entry if it is still unused. */
  protected abstract optionalRemove(): void
}
