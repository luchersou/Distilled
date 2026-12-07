/**
 * Locks and stalled jobs: what happens when a worker dies mid-job.
 *
 * A worker that takes a job gets a lock with a TTL (`lockDuration`, 30 s by
 * default) and keeps renewing it while the job runs (`extendLocks`). If the
 * worker crashes, loses its network, or blocks its event loop with CPU work,
 * the renewals stop and the lock expires on its own.
 *
 * `moveStalledJobsToWait` finds those jobs. It runs in two rounds, because a
 * job that just became active may not have a lock yet:
 *
 *   round N:    every id in `active` is copied into the `stalled` set.
 *               Renewing a lock removes the id from that set.
 *   round N+1:  an id still in `stalled` whose lock is gone was not renewed
 *               for a whole interval: its worker is presumed dead. The job
 *               goes back to `wait`, or to `failed` once it has stalled more
 *               than `maxStalledCount` times.
 *
 * Every worker runs the check on a timer. The `stalled-check` key, with a
 * TTL of one interval, makes sure only one of them actually does it per round.
 */
import type { MemoryRedis } from '../redis/memory-redis.ts'
import type { QueueKeys } from '../queue-keys.ts'
import { addJobToWaitOrPrioritized, emit } from './includes.ts'

export interface StalledArgs {
  readonly maxStalledCount: number
  readonly stalledInterval: number
  readonly now: number
}

export interface StalledResult {
  /** Moved back to `wait`. */
  readonly stalled: string[]
  /** Stalled too many times: moved to `failed`. */
  readonly failed: string[]
}

export function moveStalledJobsToWait(redis: MemoryRedis, keys: QueueKeys, args: StalledArgs): StalledResult {
  const result: StalledResult = { stalled: [], failed: [] }
  if (redis.exists(keys.stalledCheck)) return result
  redis.set(keys.stalledCheck, String(args.now), { px: args.stalledInterval })

  for (const jobId of redis.smembers(keys.stalled)) {
    const jobKey = keys.job(jobId)
    if (redis.exists(`${jobKey}:lock`)) continue
    if (redis.lrem(keys.active, 1, jobId) === 0) continue // finished in the meantime

    const stalledCount = redis.hincrby(jobKey, 'stc', 1)
    if (stalledCount > args.maxStalledCount) {
      // The original (since v6) marks the job and lets the next worker that
      // takes it fail it; failing it here directly is what older versions did.
      const failedReason = 'job stalled more than allowable limit'
      redis.zadd(keys.failed, args.now, jobId)
      redis.hset(jobKey, { failedReason, finishedOn: String(args.now) })
      redis.hincrby(jobKey, 'atm', 1)
      emit(redis, keys, { event: 'failed', jobId, failedReason, prev: 'active' })
      result.failed.push(jobId)
    } else {
      addJobToWaitOrPrioritized(redis, keys, jobId, 'rpush') // to the front: it waited long enough
      emit(redis, keys, { event: 'waiting', jobId, prev: 'active' })
      emit(redis, keys, { event: 'stalled', jobId })
      result.stalled.push(jobId)
    }
  }
  redis.del(keys.stalled)

  // Round N for the next check: every job active now is a suspect.
  const active = redis.lrange(keys.active, 0, -1)
  if (active.length > 0) redis.sadd(keys.stalled, ...active)
  return result
}

/**
 * Renews the locks of the jobs a worker is running, all in one round trip.
 * Returns the ids whose lock was lost (expired, or now owned by someone else).
 */
export function extendLocks(
  redis: MemoryRedis,
  keys: QueueKeys,
  jobs: ReadonlyArray<{ jobId: string; token: string }>,
  lockDuration: number,
): string[] {
  const lost: string[] = []
  for (const { jobId, token } of jobs) {
    const lockKey = `${keys.job(jobId)}:lock`
    if (redis.get(lockKey) === token) {
      redis.set(lockKey, token, { px: lockDuration })
      redis.srem(keys.stalled, jobId)
    } else {
      lost.push(jobId)
    }
  }
  return lost
}
