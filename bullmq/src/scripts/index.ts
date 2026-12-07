/**
 * The client side of the scripts: one method per script, each one a round
 * trip to the store.
 *
 * In the original, `scripts.ts` packs the arguments with msgpack, sends
 * `EVALSHA <sha> <keys> <args>` through ioredis, and maps the reply back.
 * Here `eval` takes the function directly, but the shape is the same: the
 * client decides *what* to ask, the script decides *how*, atomically, and
 * negative replies become errors on this side.
 */
import type { MemoryRedis } from '../redis/memory-redis.ts'
import type { QueueKeys } from '../queue-keys.ts'
import { scriptError } from '../errors.ts'
import { addJob, type AddJobArgs } from './add-job.ts'
import { moveToActive, type MoveToActiveArgs, type NextJob } from './move-to-active.ts'
import { moveToFinished, type MoveToFinishedArgs } from './move-to-finished.ts'
import { moveToDelayed, retryJob, type RetryArgs } from './retry.ts'
import { extendLocks, moveStalledJobsToWait, type StalledArgs, type StalledResult } from './stalled.ts'
import * as ops from './queue-ops.ts'
import type { JobState } from './queue-ops.ts'

export class Scripts {
  readonly #redis: MemoryRedis
  readonly #keys: QueueKeys

  constructor(redis: MemoryRedis, keys: QueueKeys) {
    this.#redis = redis
    this.#keys = keys
  }

  #run<T>(script: (redis: MemoryRedis, keys: QueueKeys) => T): Promise<T> {
    return this.#redis.eval((redis) => script(redis, this.#keys))
  }

  async addJob(args: AddJobArgs): Promise<string> {
    const result = await this.#run((r, k) => addJob(r, k, args))
    if (typeof result === 'number') throw scriptError(result, args.opts.jobId ?? '?', 'addJob')
    return result
  }

  moveToActive(args: MoveToActiveArgs): Promise<NextJob> {
    return this.#run((r, k) => moveToActive(r, k, args))
  }

  async moveToFinished(args: MoveToFinishedArgs): Promise<NextJob | undefined> {
    const result = await this.#run((r, k) => moveToFinished(r, k, args))
    if (typeof result === 'number') {
      if (result < 0) throw scriptError(result, args.jobId, 'moveToFinished')
      return undefined
    }
    return result
  }

  async retryJob(args: RetryArgs & { lifo: boolean }): Promise<void> {
    const code = await this.#run((r, k) => retryJob(r, k, args))
    if (code < 0) throw scriptError(code, args.jobId, 'retryJob')
  }

  async moveToDelayed(args: RetryArgs & { delay: number }): Promise<void> {
    const code = await this.#run((r, k) => moveToDelayed(r, k, args))
    if (code < 0) throw scriptError(code, args.jobId, 'moveToDelayed')
  }

  moveStalledJobsToWait(args: StalledArgs): Promise<StalledResult> {
    return this.#run((r, k) => moveStalledJobsToWait(r, k, args))
  }

  extendLocks(jobs: ReadonlyArray<{ jobId: string; token: string }>, lockDuration: number): Promise<string[]> {
    return this.#run((r, k) => extendLocks(r, k, jobs, lockDuration))
  }

  pause(paused: boolean): Promise<void> {
    return this.#run((r, k) => ops.pause(r, k, paused))
  }

  isPaused(): Promise<boolean> {
    return this.#run((r, k) => r.hget(k.meta, 'paused') !== null)
  }

  setGlobalConcurrency(concurrency: number): Promise<void> {
    return this.#run((r, k) => r.hset(k.meta, { concurrency: String(concurrency) }))
  }

  getCounts(states: readonly JobState[]): Promise<Record<string, number>> {
    return this.#run((r, k) => ops.getCounts(r, k, states))
  }

  getRanges(states: readonly JobState[]): Promise<string[]> {
    return this.#run((r, k) => ops.getRanges(r, k, states))
  }

  /** The job's hash, or undefined if there is no such job. */
  getJobFields(jobId: string): Promise<Record<string, string> | undefined> {
    return this.#run((r, k) => (r.exists(k.job(jobId)) ? r.hgetall(k.job(jobId)) : undefined))
  }

  getChildrenValues(jobId: string): Promise<Record<string, string>> {
    return this.#run((r, k) => r.hgetall(`${k.job(jobId)}:processed`))
  }

  getState(jobId: string): Promise<JobState | 'unknown'> {
    return this.#run((r, k) => ops.getState(r, k, jobId))
  }

  async updateProgress(jobId: string, progress: string): Promise<void> {
    const code = await this.#run((r, k) => ops.updateProgress(r, k, jobId, progress))
    if (code < 0) throw scriptError(code, jobId, 'updateProgress')
  }

  async promote(jobId: string): Promise<void> {
    const code = await this.#run((r, k) => ops.promote(r, k, jobId))
    if (code < 0) throw scriptError(code, jobId, 'promote', 'delayed')
  }

  async reprocessJob(jobId: string, from: 'completed' | 'failed'): Promise<void> {
    const code = await this.#run((r, k) => ops.reprocessJob(r, k, jobId, from))
    if (code < 0) throw scriptError(code, jobId, 'reprocessJob', from)
  }

  async removeJob(jobId: string): Promise<boolean> {
    return (await this.#run((r, k) => ops.removeJob(r, k, jobId))) === 1
  }

  drain(includeDelayed: boolean): Promise<void> {
    return this.#run((r, k) => ops.drain(r, k, includeDelayed))
  }
}
