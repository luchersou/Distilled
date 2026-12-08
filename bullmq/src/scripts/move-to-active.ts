/**
 * `moveToActive`: a worker takes the next job.
 *
 * This is the heart of the queue. In one atomic step it promotes due delayed
 * jobs, checks the rate limit and the pause flag, moves an id from `wait`
 * (or `prioritized`) to `active`, and writes the lock. Two workers running
 * it at the same time cannot get the same job, because they cannot run it
 * at the same time.
 *
 * When there is no job it says *when to look again*: the rate-limit window
 * still to wait, or the time the next delayed job is due. The worker uses
 * that to block for exactly the right amount of time.
 */
import type { MemoryRedis } from '../redis/memory-redis.ts'
import type { QueueKeys } from '../queue-keys.ts'
import {
  addBaseMarkerIfNeeded,
  emit,
  getNextDelayedTimestamp,
  isQueuePausedOrMaxed,
  promoteDelayedJobs,
} from './includes.ts'

export interface RateLimiterOptions {
  /** At most `max` jobs start in each window of `duration` ms, across all workers. */
  readonly max: number
  readonly duration: number
}

export interface MoveToActiveArgs {
  /** Proves ownership later: only the holder of this token may finish the job. */
  readonly token: string
  readonly lockDuration: number
  readonly now: number
  readonly limiter?: RateLimiterOptions
  /** Stored in the job as `processedBy`. */
  readonly workerName?: string
}

export interface NextJob {
  /** The job's hash, if one was taken. */
  readonly job?: { readonly id: string; readonly fields: Record<string, string> }
  /** > 0 when rate limited: ms until the window ends. */
  readonly rateLimitDelay: number
  /** > 0 when only delayed jobs remain: the time the next one is due. */
  readonly delayUntil: number
}

export function moveToActive(redis: MemoryRedis, keys: QueueKeys, args: MoveToActiveArgs): NextJob {
  const isPausedOrMaxed = isQueuePausedOrMaxed(redis, keys)
  promoteDelayedJobs(redis, keys, args.now)

  const rateLimitDelay = getRateLimitTtl(redis, keys, args.limiter)
  if (rateLimitDelay > 0) return { rateLimitDelay, delayUntil: 0 }
  if (isPausedOrMaxed) return { rateLimitDelay: 0, delayUntil: 0 }

  // RPOPLPUSH: the oldest id leaves `wait` and enters `active` in one move.
  let jobId = redis.rpoplpush(keys.wait, keys.active)
  if (jobId === null) {
    const [first] = redis.zpopmin(keys.prioritized)
    if (first !== undefined) {
      jobId = first.member
      redis.lpush(keys.active, jobId)
    } else {
      redis.del(keys.pc)
    }
  }
  if (jobId !== null) return prepareJobForProcessing(redis, keys, jobId, args)

  return { rateLimitDelay: 0, delayUntil: getNextDelayedTimestamp(redis, keys) ?? 0 }
}

function prepareJobForProcessing(redis: MemoryRedis, keys: QueueKeys, jobId: string, args: MoveToActiveArgs): NextJob {
  const jobKey = keys.job(jobId)

  // Count this job in the current rate-limit window. The first job opens the window.
  if (args.limiter) {
    if (redis.incr(keys.limiter) === 1) redis.pexpire(keys.limiter, args.limiter.duration)
  }

  // The lock expires by itself. If the worker dies, nobody has to release it.
  redis.set(`${jobKey}:lock`, args.token, { px: args.lockDuration })

  redis.hset(jobKey, {
    processedOn: String(args.now),
    ...(args.workerName !== undefined && { processedBy: args.workerName }),
  })
  redis.hincrby(jobKey, 'ats', 1) // attempts started
  emit(redis, keys, { event: 'active', jobId, prev: 'waiting' })

  // Only one blocked worker was woken by the marker. Put it back, so that
  // another idle worker wakes up and checks whether more jobs are waiting.
  addBaseMarkerIfNeeded(redis, keys, false)

  return { job: { id: jobId, fields: redis.hgetall(jobKey) }, rateLimitDelay: 0, delayUntil: 0 }
}

function getRateLimitTtl(redis: MemoryRedis, keys: QueueKeys, limiter: RateLimiterOptions | undefined): number {
  if (limiter === undefined) return 0
  if (Number(redis.get(keys.limiter) ?? 0) < limiter.max) return 0
  return Math.max(redis.pttl(keys.limiter), 0)
}
