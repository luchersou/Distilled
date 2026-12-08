/**
 * `retryJob` and `moveToDelayed`: a job failed, but has attempts left.
 *
 * Without a backoff it goes straight back to `wait`; with one it goes to
 * `delayed`, scored with the time of the next attempt. Either way the worker
 * must still own the lock, as in `moveToFinished`, and `attemptsMade` goes up.
 *
 * `moveToDelayed` is also how a job that is not done yet comes back later,
 * which is why the original keeps it as a separate script.
 */
import type { MemoryRedis } from '../redis/memory-redis.ts'
import type { QueueKeys } from '../queue-keys.ts'
import {
  addDelayMarkerIfNeeded,
  addJobToWaitOrPrioritized,
  emit,
  ErrorCode,
  getDelayedScore,
  promoteDelayedJobs,
  removeLock,
} from './includes.ts'

export interface RetryArgs {
  readonly jobId: string
  readonly token: string
  readonly now: number
  readonly fieldsToUpdate?: Record<string, string>
}

/** Active → wait (or prioritized), at the back of the line, or the front with `lifo`. */
export function retryJob(redis: MemoryRedis, keys: QueueKeys, args: RetryArgs & { lifo: boolean }): number {
  promoteDelayedJobs(redis, keys, args.now)
  const jobKey = keys.job(args.jobId)
  if (!redis.exists(jobKey)) return ErrorCode.JobNotExist
  const lockError = removeLock(redis, keys, args.jobId, args.token)
  if (lockError < 0) return lockError
  if (args.fieldsToUpdate) redis.hset(jobKey, args.fieldsToUpdate)
  if (redis.lrem(keys.active, -1, args.jobId) < 1) return ErrorCode.JobNotInState

  addJobToWaitOrPrioritized(redis, keys, args.jobId, args.lifo ? 'rpush' : 'lpush')
  redis.hincrby(jobKey, 'atm', 1)
  emit(redis, keys, { event: 'waiting', jobId: args.jobId, prev: 'active' })
  return 0
}

/** Active → delayed, due `delay` ms from now. */
export function moveToDelayed(redis: MemoryRedis, keys: QueueKeys, args: RetryArgs & { delay: number }): number {
  const jobKey = keys.job(args.jobId)
  if (!redis.exists(jobKey)) return ErrorCode.JobNotExist
  const lockError = removeLock(redis, keys, args.jobId, args.token)
  if (lockError < 0) return lockError
  if (args.fieldsToUpdate) redis.hset(jobKey, args.fieldsToUpdate)
  if (redis.lrem(keys.active, -1, args.jobId) < 1) return ErrorCode.JobNotInState

  const { score, delayedTimestamp } = getDelayedScore(redis, keys, args.now, args.delay)
  redis.hincrby(jobKey, 'atm', 1)
  redis.hset(jobKey, { delay: String(args.delay) })
  redis.zadd(keys.delayed, score, args.jobId)
  emit(redis, keys, { event: 'delayed', jobId: args.jobId, delay: String(delayedTimestamp) })
  // Wake a worker when it is due, in case every worker is idle by then.
  addDelayMarkerIfNeeded(redis, keys)
  return 0
}
