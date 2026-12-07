/**
 * Worker: takes jobs from a queue and runs a processor on them.
 *
 * The main loop, in short:
 *
 *   while not closing:
 *     while a slot is free:            (concurrency = number of slots)
 *       job = moveToActive()           one script: take a job + lock it
 *       no job? stop filling
 *       run the job in the free slot
 *     all slots busy  → wait for one to finish
 *     rate limited    → sleep until the window ends
 *     queue is empty  → BZPOPMIN marker, timeout = until the next delayed job
 *
 * A slot does not hand its work back to the loop when its job ends:
 * `moveToFinished` also fetches the next job in the same round trip, and the
 * slot carries on with it. The loop only steps in when the queue runs dry.
 *
 * Next to the loop, two timers run:
 *   - the LockManager renews the locks of running jobs;
 *   - the stalled checker returns jobs of dead workers to the queue (any
 *     worker can do it for all of them; see scripts/stalled.ts).
 *
 * Idle workers do not poll. They block on the marker, and every script that
 * makes a job ready adds to the marker, which wakes one of them up.
 */
import { randomUUID } from 'node:crypto'
import type { BackoffStrategy } from './backoffs.ts'
import { Job, type QueueContext } from './job.ts'
import { LockManager } from './lock-manager.ts'
import { QueueBase, type QueueBaseOptions } from './queue-base.ts'
import type { MoveToActiveArgs, NextJob, RateLimiterOptions } from './scripts/move-to-active.ts'

export type Processor<Data = any, Result = any> = (job: Job<Data, Result>, token: string) => Promise<Result>

export interface WorkerOptions extends QueueBaseOptions {
  /** Jobs run at the same time by this worker. Default 1. */
  readonly concurrency?: number
  /** Start the main loop in the constructor. Default true; otherwise call `run()`. */
  readonly autorun?: boolean
  /** TTL of a job lock, in ms. Default 30 000. */
  readonly lockDuration?: number
  /** How often locks are renewed, in ms. Default lockDuration / 2. */
  readonly lockRenewTime?: number
  /** How often to look for stalled jobs, in ms. Default 30 000. */
  readonly stalledInterval?: number
  /** Times a job may stall before it fails. Default 1. */
  readonly maxStalledCount?: number
  /** How long to block when the queue is empty, in seconds, before checking again. Default 5. */
  readonly drainDelay?: number
  /** Global rate limit, shared by all workers of the queue. */
  readonly limiter?: RateLimiterOptions
  /** Stored on each job as `processedBy`. */
  readonly name?: string
  readonly settings?: { readonly backoffStrategy?: BackoffStrategy }
}

export interface WorkerListener<Data, Result> {
  active: (job: Job<Data, Result>, prev: string) => void
  completed: (job: Job<Data, Result>, result: Result, prev: string) => void
  /** Every failed attempt, including the ones that will be retried. */
  failed: (job: Job<Data, Result> | undefined, error: Error, prev: string) => void
  stalled: (jobId: string, prev: string) => void
  drained: () => void
  lockRenewalFailed: (jobIds: string[]) => void
  error: (error: Error) => void
  paused: () => void
  resumed: () => void
  closing: () => void
  closed: () => void
}

export interface Worker<Data, Result> {
  on<E extends keyof WorkerListener<Data, Result>>(event: E, listener: WorkerListener<Data, Result>[E]): this
  once<E extends keyof WorkerListener<Data, Result>>(event: E, listener: WorkerListener<Data, Result>[E]): this
}

export class Worker<Data = any, Result = any> extends QueueBase implements QueueContext {
  readonly id = randomUUID()
  readonly concurrency: number
  readonly opts: Required<Pick<WorkerOptions, 'lockDuration' | 'lockRenewTime' | 'stalledInterval' | 'maxStalledCount' | 'drainDelay'>> &
    WorkerOptions

  readonly #processor: Processor<Data, Result>
  readonly #lockManager: LockManager
  readonly #slots = new Set<Promise<void>>()
  #running: Promise<void> | undefined
  #closingFlag = false
  #force = false
  #paused = false
  #drained = false
  /** Rate limited until this time. */
  #limitUntil = 0
  /** The next delayed job is due at this time: no point asking before. */
  #blockUntil = 0
  #tokenCounter = 0
  #stalledTimer: ReturnType<typeof setInterval> | undefined
  /** Interrupts the current BZPOPMIN or rate-limit sleep. */
  #blocking: AbortController | undefined
  #wakeUps = new Set<() => void>()

  constructor(name: string, processor: Processor<Data, Result>, opts: WorkerOptions) {
    super(name, opts)
    const lockDuration = opts.lockDuration ?? 30_000
    this.opts = {
      ...opts,
      lockDuration,
      lockRenewTime: opts.lockRenewTime ?? lockDuration / 2,
      stalledInterval: opts.stalledInterval ?? 30_000,
      maxStalledCount: opts.maxStalledCount ?? 1,
      drainDelay: opts.drainDelay ?? 5,
    }
    this.concurrency = opts.concurrency ?? 1
    this.#processor = processor
    this.#lockManager = new LockManager(this.scripts, this.opts, (jobIds) => this.emit('lockRenewalFailed', jobIds))
    if (opts.autorun !== false) {
      this.run().catch((error) => this.emit('error', error))
    }
  }

  get backoffStrategy(): BackoffStrategy | undefined {
    return this.opts.settings?.backoffStrategy
  }

  isRunning(): boolean {
    return this.#running !== undefined
  }

  /** Starts the main loop. Resolves when the worker is closed. */
  run(): Promise<void> {
    if (this.#running) throw new Error('Worker is already running.')
    if (this.#closingFlag) throw new Error('Worker is closing.')
    this.#lockManager.start()
    void this.#checkStalledJobs()
    this.#stalledTimer = setInterval(() => void this.#checkStalledJobs(), this.opts.stalledInterval)
    this.#running = this.#mainLoop()
    return this.#running
  }

  async #mainLoop(): Promise<void> {
    while (!this.#closingFlag) {
      while (!this.#closingFlag && !this.#paused && this.#slots.size < this.concurrency) {
        const job = await this.#getNextJob()
        if (!job) break
        this.#startSlot(job)
      }
      if (this.#closingFlag) break

      if (this.#paused || this.#slots.size >= this.concurrency) {
        await Promise.race([...this.#slots, this.#nextWakeUp()])
      } else if (this.#limitUntil > Date.now()) {
        await this.#sleep(this.#limitUntil - Date.now())
      } else {
        await this.#waitForJob()
      }
    }
    if (!this.#force) await Promise.all(this.#slots)
  }

  #newToken(): string {
    return `${this.id}:${this.#tokenCounter++}`
  }

  #moveToActiveArgs(): MoveToActiveArgs {
    return {
      token: this.#newToken(),
      lockDuration: this.opts.lockDuration,
      now: Date.now(),
      ...(this.opts.limiter && { limiter: this.opts.limiter }),
      ...(this.opts.name !== undefined && { workerName: this.opts.name }),
    }
  }

  async #getNextJob(): Promise<Job<Data, Result> | undefined> {
    if (this.#blockUntil > Date.now() || this.#limitUntil > Date.now()) return undefined
    const args = this.#moveToActiveArgs()
    const next = await this.scripts.moveToActive(args)
    return this.#nextJobFrom(next, args.token)
  }

  #nextJobFrom(next: NextJob | undefined, token: string): Job<Data, Result> | undefined {
    if (next === undefined) return undefined
    this.#limitUntil = next.rateLimitDelay > 0 ? Date.now() + next.rateLimitDelay : 0
    this.#blockUntil = next.delayUntil
    if (!next.job) {
      if (!this.#drained) {
        this.#drained = true
        this.emit('drained')
      }
      return undefined
    }
    this.#drained = false
    const job = Job.fromFields<Data, Result>(this, next.job.id, next.job.fields)
    job.token = token
    return job
  }

  /**
   * Blocks on the marker until a job is ready, the next delayed job is due,
   * or `drainDelay` passes, whichever comes first.
   */
  async #waitForJob(): Promise<void> {
    const timeout = this.#blockUntil > 0 ? this.#blockUntil - Date.now() : this.opts.drainDelay * 1000
    if (timeout <= 0) {
      this.#blockUntil = 0
      return
    }
    this.#blocking = new AbortController()
    const marker = await this.connection.bzpopmin(this.keys.marker, timeout, this.#blocking.signal)
    this.#blocking = undefined
    // Member "1" is a delay marker: its score is when the next delayed job is due.
    if (marker !== null && marker.score > Date.now()) {
      this.#blockUntil = this.#blockUntil > 0 ? Math.min(this.#blockUntil, marker.score) : marker.score
    } else {
      this.#blockUntil = 0
    }
  }

  async #sleep(ms: number): Promise<void> {
    this.#blocking = new AbortController()
    const signal = this.#blocking.signal
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms)
      signal.addEventListener('abort', () => {
        clearTimeout(timer)
        resolve()
      })
    })
    this.#blocking = undefined
  }

  #nextWakeUp(): Promise<void> {
    return new Promise((resolve) => this.#wakeUps.add(resolve))
  }

  #wakeUp(): void {
    for (const resolve of this.#wakeUps) resolve()
    this.#wakeUps.clear()
    this.#blocking?.abort()
  }

  /** A slot runs its job, then the job `moveToFinished` fetched, and so on. */
  #startSlot(first: Job<Data, Result>): void {
    const slot = (async () => {
      let job: Job<Data, Result> | undefined = first
      while (job) job = await this.#processJob(job)
    })().finally(() => this.#slots.delete(slot))
    this.#slots.add(slot)
  }

  async #processJob(job: Job<Data, Result>): Promise<Job<Data, Result> | undefined> {
    const token = job.token!
    this.#lockManager.track(job.id, token)
    this.emit('active', job, 'waiting')
    try {
      let outcome: { result: Result } | { error: Error }
      try {
        outcome = { result: await this.#processor(job, token) }
      } catch (error) {
        outcome = { error: error instanceof Error ? error : new Error(String(error)) }
      }

      // Fetch the next job along with the result, unless we are about to stop.
      const fetchNext = !this.#closingFlag && !this.#paused ? this.#moveToActiveArgs() : undefined
      let next: NextJob | undefined
      if ('error' in outcome) {
        next = await job.moveToFailed(outcome.error, token, fetchNext)
        this.emit('failed', job, outcome.error, 'active')
      } else {
        next = await job.moveToCompleted(outcome.result, token, fetchNext)
        this.emit('completed', job, outcome.result, 'active')
      }
      return fetchNext && this.#nextJobFrom(next, fetchNext.token)
    } catch (error) {
      // The script refused: most often the lock was lost and the job now belongs elsewhere.
      this.emit('error', error as Error)
      return undefined
    } finally {
      this.#lockManager.untrack(job.id)
    }
  }

  async #checkStalledJobs(): Promise<void> {
    try {
      const { stalled, failed } = await this.scripts.moveStalledJobsToWait({
        maxStalledCount: this.opts.maxStalledCount,
        stalledInterval: this.opts.stalledInterval,
        now: Date.now(),
      })
      for (const jobId of stalled) this.emit('stalled', jobId, 'active')
      for (const jobId of failed) {
        const job = await Job.fromId<Data, Result>(this, jobId)
        this.emit('failed', job, new Error('job stalled more than allowable limit'), 'active')
      }
    } catch (error) {
      this.emit('error', error as Error)
    }
  }

  /** Stops taking new jobs, in this worker only. Running jobs finish. */
  pause(): void {
    if (this.#paused) return
    this.#paused = true
    this.#wakeUp()
    this.emit('paused')
  }

  resume(): void {
    if (!this.#paused) return
    this.#paused = false
    this.#wakeUp()
    this.emit('resumed')
  }

  isPaused(): boolean {
    return this.#paused
  }

  /** The number of jobs running now. */
  get activeCount(): number {
    return this.#lockManager.trackedCount
  }

  /**
   * Stops the worker. By default it waits for running jobs to finish. With
   * `force` it does not wait and stops renewing their locks, so they will be
   * picked up again as stalled: the same thing that happens when a process
   * is killed.
   */
  close(force = false): Promise<void> {
    if (this.closing) return this.closing
    this.#closingFlag = true
    this.#force = force
    this.emit('closing')
    this.#wakeUp()
    this.closing = (async () => {
      if (force) this.#lockManager.close()
      await this.#running
      clearInterval(this.#stalledTimer)
      this.#lockManager.close()
      this.emit('closed')
    })()
    return this.closing
  }
}
