/**
 * LockManager: keeps the locks of a worker's running jobs alive.
 *
 * Every `lockRenewTime` ms (half the lock's TTL by default), it renews all
 * of them in a single script call. A renewal that fails means the lock
 * expired or someone else holds it: the job was given up for dead and may
 * already be running elsewhere. This worker can no longer finish it, and
 * `moveToFinished` will refuse when it tries.
 *
 * Renewing from a timer has a consequence worth knowing: a processor that
 * blocks the event loop (a long synchronous loop) also blocks the timer, and
 * its job is declared stalled even though the worker is alive. The original
 * offers sandboxed processors, run in a child process, for that case.
 */
import type { Scripts } from './scripts/index.ts'

export class LockManager {
  readonly #scripts: Scripts
  readonly #lockDuration: number
  readonly #renewTime: number
  readonly #onLost: (jobIds: string[]) => void
  readonly #tracked = new Map<string, string>() // jobId → token
  #timer: ReturnType<typeof setInterval> | undefined

  constructor(scripts: Scripts, opts: { lockDuration: number; lockRenewTime: number }, onLost: (jobIds: string[]) => void) {
    this.#scripts = scripts
    this.#lockDuration = opts.lockDuration
    this.#renewTime = opts.lockRenewTime
    this.#onLost = onLost
  }

  start(): void {
    this.#timer ??= setInterval(() => void this.#renew(), this.#renewTime)
  }

  track(jobId: string, token: string): void {
    this.#tracked.set(jobId, token)
  }

  untrack(jobId: string): void {
    this.#tracked.delete(jobId)
  }

  get trackedCount(): number {
    return this.#tracked.size
  }

  async #renew(): Promise<void> {
    if (this.#tracked.size === 0) return
    const jobs = [...this.#tracked].map(([jobId, token]) => ({ jobId, token }))
    const lost = await this.#scripts.extendLocks(jobs, this.#lockDuration)
    // A job may have finished while the renewal was in flight; that is not a lost lock.
    const reallyLost = lost.filter((jobId) => this.#tracked.has(jobId))
    for (const jobId of reallyLost) this.#tracked.delete(jobId)
    if (reallyLost.length > 0) this.#onLost(reallyLost)
  }

  close(): void {
    clearInterval(this.#timer)
    this.#timer = undefined
    this.#tracked.clear()
  }
}
