/**
 * Job: a client-side view of one job hash.
 *
 * The truth is the hash at `bull:<queue>:<id>` and whichever structure holds
 * the id. A `Job` object is a snapshot of that hash plus methods that run
 * scripts to change it. Two `Job` objects for the same id, in two processes,
 * are two snapshots of the same thing.
 *
 * Redis stores only strings, so `data`, `opts` and `returnvalue` are JSON in
 * the hash and decoded here. Counters use short field names, as in the
 * original: `atm` (attempts made), `ats` (attempts started), `stc` (times
 * stalled).
 */
import { calculateBackoff, normalizeBackoff, type BackoffOptions, type BackoffStrategy } from './backoffs.ts'
import { UnrecoverableError } from './errors.ts'
import type { QueueKeys } from './queue-keys.ts'
import type { Scripts } from './scripts/index.ts'
import type { KeepJobs } from './scripts/includes.ts'
import type { MoveToActiveArgs, NextJob } from './scripts/move-to-active.ts'
import type { JobState } from './scripts/queue-ops.ts'
import type { QueueEvents } from './queue-events.ts'

export interface JobsOptions {
  /** A custom id. Adding a job whose id exists is a no-op. */
  readonly jobId?: string
  /** Milliseconds to wait in `delayed` before becoming ready. */
  readonly delay?: number
  /** 1 is the highest priority. 0 (the default) means none: plain FIFO, the fastest path. */
  readonly priority?: number
  /** Put the job at the front of the line instead of the back. */
  readonly lifo?: boolean
  /** Total tries, the first one included. Default 1. */
  readonly attempts?: number
  readonly backoff?: number | BackoffOptions
  /** true removes the job when it completes; a number keeps that many; or `{ count, age }`. */
  readonly removeOnComplete?: boolean | number | KeepJobs
  readonly removeOnFail?: boolean | number | KeepJobs
  /** In a flow: when this child fails for good, fail the parent too. */
  readonly failParentOnFailure?: boolean
  /** Set by FlowProducer. `queue` is the parent's queue key, e.g. `bull:orders`. */
  readonly parent?: { readonly id: string; readonly queue: string }
}

/** What a Job needs from the queue or worker that created it. */
export interface QueueContext {
  readonly name: string
  readonly keys: QueueKeys
  readonly scripts: Scripts
  readonly backoffStrategy?: BackoffStrategy
}

export class Job<Data = any, Result = any> {
  readonly queue: QueueContext
  readonly id: string
  readonly name: string
  data: Data
  readonly opts: JobsOptions
  readonly timestamp: number
  delay: number
  readonly priority: number
  progress: unknown = 0
  attemptsMade = 0
  attemptsStarted = 0
  stalledCounter = 0
  processedOn?: number
  finishedOn?: number
  returnvalue?: Result
  failedReason?: string
  stacktrace: string[] = []
  parentKey?: string
  /** The lock token, while a worker runs this job. */
  token?: string

  constructor(queue: QueueContext, id: string, name: string, data: Data, opts: JobsOptions = {}, timestamp = Date.now()) {
    this.queue = queue
    this.id = id
    this.name = name
    this.data = data
    this.opts = opts
    this.timestamp = timestamp
    this.delay = opts.delay ?? 0
    this.priority = opts.priority ?? 0
  }

  /** Decodes a job hash. */
  static fromFields<Data, Result>(queue: QueueContext, id: string, fields: Record<string, string>): Job<Data, Result> {
    const job = new Job<Data, Result>(
      queue,
      id,
      fields.name ?? '',
      JSON.parse(fields.data ?? 'null'),
      JSON.parse(fields.opts ?? '{}'),
      Number(fields.timestamp ?? 0),
    )
    job.delay = Number(fields.delay ?? 0)
    if (fields.progress !== undefined) job.progress = JSON.parse(fields.progress)
    job.attemptsMade = Number(fields.atm ?? 0)
    job.attemptsStarted = Number(fields.ats ?? 0)
    job.stalledCounter = Number(fields.stc ?? 0)
    if (fields.processedOn !== undefined) job.processedOn = Number(fields.processedOn)
    if (fields.finishedOn !== undefined) job.finishedOn = Number(fields.finishedOn)
    if (fields.returnvalue !== undefined) job.returnvalue = JSON.parse(fields.returnvalue)
    if (fields.failedReason !== undefined) job.failedReason = fields.failedReason
    if (fields.stacktrace !== undefined) job.stacktrace = JSON.parse(fields.stacktrace)
    if (fields.parentKey !== undefined) job.parentKey = fields.parentKey
    return job
  }

  static async fromId<Data, Result>(queue: QueueContext, id: string): Promise<Job<Data, Result> | undefined> {
    const fields = await queue.scripts.getJobFields(id)
    return fields && Job.fromFields<Data, Result>(queue, id, fields)
  }

  getState(): Promise<JobState | 'unknown'> {
    return this.queue.scripts.getState(this.id)
  }

  /** Any JSON value. Workers call it while running; QueueEvents hears about it. */
  async updateProgress(progress: unknown): Promise<void> {
    this.progress = progress
    await this.queue.scripts.updateProgress(this.id, JSON.stringify(progress))
  }

  /** Delayed → waiting, now. */
  promote(): Promise<void> {
    return this.queue.scripts.promote(this.id)
  }

  /** Runs a finished job again. */
  async retry(state: 'completed' | 'failed' = 'failed'): Promise<void> {
    await this.queue.scripts.reprocessJob(this.id, state)
    this.attemptsMade = 0
    delete this.failedReason
    delete this.finishedOn
  }

  /** Removes the job, unless a worker is running it. */
  remove(): Promise<boolean> {
    return this.queue.scripts.removeJob(this.id)
  }

  /** For a parent in a flow: its children's return values, by child job key. */
  async getChildrenValues<T = unknown>(): Promise<Record<string, T>> {
    const raw = await this.queue.scripts.getChildrenValues(this.id)
    return Object.fromEntries(Object.entries(raw).map(([key, value]) => [key, JSON.parse(value) as T]))
  }

  /**
   * Resolves with the return value when the job completes, or rejects when it
   * fails for good, wherever it runs. It listens first and only then checks
   * the current state: checking first could miss a job that finishes in
   * between, and its event would never come.
   */
  async waitUntilFinished(queueEvents: QueueEvents, ttl?: number): Promise<Result> {
    await queueEvents.waitUntilReady()
    return new Promise<Result>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const cleanup = () => {
        clearTimeout(timer)
        queueEvents.off(`completed:${this.id}`, onCompleted)
        queueEvents.off(`failed:${this.id}`, onFailed)
      }
      const onCompleted = (args: { returnvalue: Result }) => {
        cleanup()
        resolve(args.returnvalue)
      }
      const onFailed = (args: { failedReason: string }) => {
        cleanup()
        reject(new Error(args.failedReason))
      }
      queueEvents.on(`completed:${this.id}`, onCompleted)
      queueEvents.on(`failed:${this.id}`, onFailed)
      if (ttl !== undefined) {
        timer = setTimeout(() => onFailed({ failedReason: `Job wait ${this.name} timed out after ${ttl}ms (id=${this.id})` }), ttl)
      }

      void Job.fromId<Data, Result>(this.queue, this.id).then(async (job) => {
        const state = await this.getState()
        if (state === 'completed') onCompleted({ returnvalue: job!.returnvalue as Result })
        else if (state === 'failed') onFailed({ failedReason: job!.failedReason ?? '' })
      })
    })
  }

  // ── Used by the worker that holds the lock ──────────────────────────

  async moveToCompleted(returnValue: Result, token: string, fetchNext?: MoveToActiveArgs): Promise<NextJob | undefined> {
    const now = Date.now()
    const next = await this.queue.scripts.moveToFinished({
      jobId: this.id,
      token,
      target: 'completed',
      value: JSON.stringify(returnValue ?? null),
      now,
      keepJobs: toKeepJobs(this.opts.removeOnComplete),
      attempts: this.opts.attempts ?? 1,
      ...(fetchNext && { fetchNext }),
    })
    this.returnvalue = returnValue
    this.finishedOn = now
    this.attemptsMade++
    return next
  }

  /**
   * The processor threw. Retry now, retry later (backoff), or fail for good.
   * The decision is made here, on the client, because the backoff can be a
   * user function; the scripts only carry it out.
   */
  async moveToFailed(error: Error, token: string, fetchNext?: MoveToActiveArgs): Promise<NextJob | undefined> {
    this.failedReason = error.message
    this.stacktrace = [...this.stacktrace, error.stack ?? String(error)].slice(-10)
    const fieldsToUpdate = { failedReason: this.failedReason, stacktrace: JSON.stringify(this.stacktrace) }
    const now = Date.now()

    const [shouldRetry, retryDelay] = await this.#shouldRetry(error)
    let next: NextJob | undefined
    if (shouldRetry && retryDelay > 0) {
      await this.queue.scripts.moveToDelayed({ jobId: this.id, token, now, delay: retryDelay, fieldsToUpdate })
      this.delay = retryDelay
    } else if (shouldRetry) {
      await this.queue.scripts.retryJob({ jobId: this.id, token, now, lifo: !!this.opts.lifo, fieldsToUpdate })
    } else {
      next = await this.queue.scripts.moveToFinished({
        jobId: this.id,
        token,
        target: 'failed',
        value: this.failedReason,
        now,
        keepJobs: toKeepJobs(this.opts.removeOnFail),
        attempts: this.opts.attempts ?? 1,
        fieldsToUpdate,
        ...(fetchNext && { fetchNext }),
      })
      this.finishedOn = now
    }
    this.attemptsMade++
    return next
  }

  async #shouldRetry(error: Error): Promise<[boolean, number]> {
    const attempts = this.opts.attempts ?? 1
    if (this.attemptsMade + 1 >= attempts || error instanceof UnrecoverableError || error.name === 'UnrecoverableError') {
      return [false, 0]
    }
    const delay = await calculateBackoff(
      normalizeBackoff(this.opts.backoff),
      this.attemptsMade + 1,
      error,
      this,
      this.queue.backoffStrategy,
    )
    if (delay === -1) return [false, 0]
    return [true, delay ?? 0]
  }
}

/** `removeOnComplete` / `removeOnFail` → what the script keeps. */
export function toKeepJobs(option: boolean | number | KeepJobs | undefined): KeepJobs {
  if (option === true) return { count: 0 }
  if (typeof option === 'number') return { count: option }
  if (option === false || option === undefined) return {}
  return option
}
