/**
 * `addJob`: store a job and put its id where it belongs.
 *
 * The original splits this into four Lua scripts (`addStandardJob`,
 * `addDelayedJob`, `addPrioritizedJob`, `addParentJob`) that share most of
 * their code. They all do the same three things in one step: take an id,
 * write the job hash, and push the id into the structure that matches the
 * job's options. A worker can never see an id whose hash is not written yet.
 */
import type { MemoryRedis } from '../redis/memory-redis.ts'
import type { QueueKeys } from '../queue-keys.ts'
import type { JobsOptions } from '../job.ts'
import {
  addDelayMarkerIfNeeded,
  addJobInTargetList,
  addJobWithPriority,
  emit,
  ErrorCode,
  getDelayedScore,
  isQueuePausedOrMaxed,
} from './includes.ts'

export interface AddJobArgs {
  readonly name: string
  /** Already JSON-encoded: Redis stores strings. */
  readonly data: string
  readonly opts: JobsOptions
  readonly timestamp: number
  /**
   * A parent in a flow: it starts in `waiting-children` and moves on once
   * every child has completed.
   */
  readonly waitChildren?: boolean
}

/** Returns the job id, or a negative error code. */
export function addJob(redis: MemoryRedis, keys: QueueKeys, args: AddJobArgs): string | number {
  const { opts, timestamp } = args
  const parentKey = opts.parent ? `${opts.parent.queue}:${opts.parent.id}` : undefined
  if (parentKey !== undefined && !redis.exists(parentKey)) return ErrorCode.ParentJobNotExist

  // The counter always moves, even for a custom id, as in the original.
  const counter = redis.incr(keys.id)
  const jobId = opts.jobId ?? String(counter)
  const jobKey = keys.job(jobId)

  // A custom id makes adding idempotent: the second add is a no-op.
  if (opts.jobId !== undefined && redis.exists(jobKey)) {
    emit(redis, keys, { event: 'duplicated', jobId })
    return jobId
  }

  const delay = opts.delay ?? 0
  const priority = opts.priority ?? 0
  redis.hset(jobKey, {
    name: args.name,
    data: args.data,
    opts: JSON.stringify(opts),
    timestamp: String(timestamp),
    delay: String(delay),
    priority: String(priority),
    ...(parentKey !== undefined && { parentKey, parent: JSON.stringify(opts.parent) }),
  })
  emit(redis, keys, { event: 'added', jobId, name: args.name })

  if (args.waitChildren) {
    redis.zadd(keys.waitingChildren, timestamp, jobId)
    emit(redis, keys, { event: 'waiting-children', jobId })
  } else if (delay > 0) {
    const { score, delayedTimestamp } = getDelayedScore(redis, keys, timestamp, delay)
    redis.zadd(keys.delayed, score, jobId)
    emit(redis, keys, { event: 'delayed', jobId, delay: String(delayedTimestamp) })
    addDelayMarkerIfNeeded(redis, keys)
  } else {
    const isPausedOrMaxed = isQueuePausedOrMaxed(redis, keys)
    if (priority > 0) addJobWithPriority(redis, keys, priority, isPausedOrMaxed, jobId)
    else addJobInTargetList(redis, keys, opts.lifo ? 'rpush' : 'lpush', isPausedOrMaxed, jobId)
    emit(redis, keys, { event: 'waiting', jobId })
  }

  // A child registers itself with its parent in the same step.
  if (parentKey !== undefined) redis.sadd(`${parentKey}:dependencies`, jobKey)
  return jobId
}
