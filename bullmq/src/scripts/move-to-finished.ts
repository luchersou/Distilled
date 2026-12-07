/**
 * `moveToFinished`: a worker reports that a job completed or failed for good.
 *
 * The worker must still hold the job's lock. If the lock expired while the
 * job ran, another worker may already have taken the job again (it looked
 * dead), and this result must be thrown away: the script refuses it.
 *
 * With `fetchNext`, the same script also takes the next job. A busy worker
 * makes one round trip per job instead of two, which matters when jobs are
 * small and Redis is across a network.
 */
import type { MemoryRedis } from '../redis/memory-redis.ts'
import type { QueueKeys } from '../queue-keys.ts'
import { moveToActive, type MoveToActiveArgs, type NextJob } from './move-to-active.ts'
import {
  emit,
  ErrorCode,
  failParent,
  moveParentToWaitIfNeeded,
  removeJobKeys,
  removeLock,
  removeOldJobs,
  type KeepJobs,
} from './includes.ts'

export interface MoveToFinishedArgs {
  readonly jobId: string
  readonly token: string
  readonly target: 'completed' | 'failed'
  /** JSON-encoded return value, or the failure message. */
  readonly value: string
  readonly now: number
  readonly keepJobs: KeepJobs
  /** The job's `attempts`, to know whether its retries are exhausted. */
  readonly attempts: number
  readonly fieldsToUpdate?: Record<string, string>
  /** Take the next job in the same step. */
  readonly fetchNext?: MoveToActiveArgs
}

/** Returns the next job when one was fetched, 0 otherwise, or a negative error code. */
export function moveToFinished(redis: MemoryRedis, keys: QueueKeys, args: MoveToFinishedArgs): NextJob | number {
  const { jobId, now, target } = args
  const jobKey = keys.job(jobId)
  if (!redis.exists(jobKey)) return ErrorCode.JobNotExist
  if (target === 'completed' && redis.scard(`${jobKey}:dependencies`) > 0) return ErrorCode.JobPendingDependencies

  const lockError = removeLock(redis, keys, jobId, args.token)
  if (lockError < 0) return lockError
  if (args.fieldsToUpdate) redis.hset(jobKey, args.fieldsToUpdate)
  if (redis.lrem(keys.active, -1, jobId) < 1) return ErrorCode.JobNotInState

  // Flows: tell the parent. The last child to complete releases it.
  const parentKey = redis.hget(jobKey, 'parentKey')
  if (parentKey !== null) {
    if (target === 'completed') {
      if (redis.srem(`${parentKey}:dependencies`, jobKey) === 1) {
        redis.hset(`${parentKey}:processed`, { [jobKey]: args.value })
        moveParentToWaitIfNeeded(redis, parentKey, now)
      }
    } else {
      const opts = JSON.parse(redis.hget(jobKey, 'opts') ?? '{}') as { failParentOnFailure?: boolean }
      if (opts.failParentOnFailure) failParent(redis, parentKey, jobKey, now)
    }
  }

  const attemptsMade = redis.hincrby(jobKey, 'atm', 1)
  const valueField = target === 'completed' ? 'returnvalue' : 'failedReason'
  if (args.keepJobs.count === 0) {
    removeJobKeys(redis, keys, jobId)
  } else {
    const finishedSet = target === 'completed' ? keys.completed : keys.failed
    redis.zadd(finishedSet, now, jobId)
    redis.hset(jobKey, { [valueField]: args.value, finishedOn: String(now) })
    removeOldJobs(redis, keys, finishedSet, args.keepJobs, now)
  }

  emit(redis, keys, { event: target, jobId, [valueField]: args.value, prev: 'active' })
  if (target === 'failed' && attemptsMade >= args.attempts) {
    emit(redis, keys, { event: 'retries-exhausted', jobId, attemptsMade: String(attemptsMade) })
  }

  if (args.fetchNext) {
    const next = moveToActive(redis, keys, args.fetchNext)
    if (next.job || next.rateLimitDelay > 0 || next.delayUntil > 0) return next
  }

  if (redis.llen(keys.wait) === 0 && redis.llen(keys.active) === 0 && redis.zcard(keys.prioritized) === 0) {
    emit(redis, keys, { event: 'drained' })
  }
  return 0
}
