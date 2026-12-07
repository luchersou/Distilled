/**
 * The smaller scripts: pausing, counting, inspecting and editing jobs.
 *
 * Even a read like "what state is job 7 in?" is a script. It looks in
 * several structures, and a job could move from one to another between two
 * separate reads, so it would be found in neither or in both.
 */
import type { MemoryRedis } from '../redis/memory-redis.ts'
import type { QueueKeys } from '../queue-keys.ts'
import {
  addBaseMarkerIfNeeded,
  addDelayMarkerIfNeeded,
  addJobToWaitOrPrioritized,
  emit,
  ErrorCode,
  removeJobKeys,
} from './includes.ts'

export type JobState = 'waiting' | 'prioritized' | 'delayed' | 'active' | 'completed' | 'failed' | 'waiting-children'

export const JOB_STATES: readonly JobState[] = [
  'waiting',
  'prioritized',
  'delayed',
  'active',
  'completed',
  'failed',
  'waiting-children',
]

/** Where each state lives. Lists hold ready and active jobs; sorted sets hold the rest. */
function stateKey(keys: QueueKeys, state: JobState): { key: string; kind: 'list' | 'zset' } {
  switch (state) {
    case 'waiting': return { key: keys.wait, kind: 'list' }
    case 'active': return { key: keys.active, kind: 'list' }
    case 'prioritized': return { key: keys.prioritized, kind: 'zset' }
    case 'delayed': return { key: keys.delayed, kind: 'zset' }
    case 'completed': return { key: keys.completed, kind: 'zset' }
    case 'failed': return { key: keys.failed, kind: 'zset' }
    case 'waiting-children': return { key: keys.waitingChildren, kind: 'zset' }
  }
}

/**
 * Pausing sets a flag and deletes the marker, so idle workers stay asleep
 * and `moveToActive` hands out nothing. The jobs stay in `wait`. Resuming
 * clears the flag and puts the marker back.
 */
export function pause(redis: MemoryRedis, keys: QueueKeys, paused: boolean): void {
  if (paused) {
    redis.hset(keys.meta, { paused: '1' })
    redis.del(keys.marker)
  } else {
    redis.hdel(keys.meta, 'paused')
    if (redis.llen(keys.wait) + redis.zcard(keys.prioritized) > 0) addBaseMarkerIfNeeded(redis, keys, false)
    else addDelayMarkerIfNeeded(redis, keys)
  }
  emit(redis, keys, { event: paused ? 'paused' : 'resumed' })
}

export function getCounts(redis: MemoryRedis, keys: QueueKeys, states: readonly JobState[]): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const state of states) {
    const { key, kind } = stateKey(keys, state)
    counts[state] = kind === 'list' ? redis.llen(key) : redis.zcard(key)
  }
  return counts
}

/**
 * Job ids in the given states. Lists come oldest first, like the original's
 * `getWaiting`, which reverses them because workers pop from the tail.
 * Finished jobs come newest first.
 */
export function getRanges(redis: MemoryRedis, keys: QueueKeys, states: readonly JobState[]): string[] {
  const ids: string[] = []
  for (const state of states) {
    const { key, kind } = stateKey(keys, state)
    if (kind === 'list') ids.push(...redis.lrange(key, 0, -1).reverse())
    else if (state === 'completed' || state === 'failed') ids.push(...redis.zrange(key, 0, -1, { rev: true }).map((m) => m.member))
    else ids.push(...redis.zrange(key, 0, -1).map((m) => m.member))
  }
  return ids
}

export function getState(redis: MemoryRedis, keys: QueueKeys, jobId: string): JobState | 'unknown' {
  for (const state of JOB_STATES) {
    const { key, kind } = stateKey(keys, state)
    const found = kind === 'list' ? redis.lrange(key, 0, -1).includes(jobId) : redis.zscore(key, jobId) !== null
    if (found) return state
  }
  return 'unknown'
}

/** Progress is stored on the job and announced on the event stream. */
export function updateProgress(redis: MemoryRedis, keys: QueueKeys, jobId: string, progress: string): number {
  if (!redis.exists(keys.job(jobId))) return ErrorCode.JobNotExist
  redis.hset(keys.job(jobId), { progress })
  emit(redis, keys, { event: 'progress', jobId, data: progress })
  return 0
}

/** Delayed → wait, now. */
export function promote(redis: MemoryRedis, keys: QueueKeys, jobId: string): number {
  if (redis.zrem(keys.delayed, jobId) === 0) return ErrorCode.JobNotInState
  redis.hset(keys.job(jobId), { delay: '0' })
  addJobToWaitOrPrioritized(redis, keys, jobId)
  emit(redis, keys, { event: 'waiting', jobId, prev: 'delayed' })
  addDelayMarkerIfNeeded(redis, keys)
  return 0
}

/** `job.retry()`: a finished job runs again, from the start. */
export function reprocessJob(redis: MemoryRedis, keys: QueueKeys, jobId: string, from: 'completed' | 'failed'): number {
  const jobKey = keys.job(jobId)
  if (!redis.exists(jobKey)) return ErrorCode.JobNotExist
  if (redis.zrem(from === 'completed' ? keys.completed : keys.failed, jobId) === 0) return ErrorCode.JobNotInState
  redis.hdel(jobKey, 'finishedOn', 'processedOn', 'returnvalue', 'failedReason', 'stacktrace')
  redis.hset(jobKey, { atm: '0' })
  addJobToWaitOrPrioritized(redis, keys, jobId)
  emit(redis, keys, { event: 'waiting', jobId, prev: from })
  return 0
}

/** Removes a job from wherever it is. A locked (running) job cannot be removed. */
export function removeJob(redis: MemoryRedis, keys: QueueKeys, jobId: string): number {
  const jobKey = keys.job(jobId)
  if (redis.exists(`${jobKey}:lock`)) return 0
  for (const state of JOB_STATES) {
    const { key, kind } = stateKey(keys, state)
    if (kind === 'list') redis.lrem(key, 0, jobId)
    else redis.zrem(key, jobId)
  }
  const parentKey = redis.hget(jobKey, 'parentKey')
  if (parentKey !== null) redis.srem(`${parentKey}:dependencies`, jobKey)
  removeJobKeys(redis, keys, jobId)
  emit(redis, keys, { event: 'removed', jobId })
  return 1
}

/** Removes every job that has not started yet. Active and finished jobs stay. */
export function drain(redis: MemoryRedis, keys: QueueKeys, includeDelayed: boolean): void {
  const ids = [
    ...redis.lrange(keys.wait, 0, -1),
    ...redis.zrange(keys.prioritized, 0, -1).map((m) => m.member),
    ...(includeDelayed ? redis.zrange(keys.delayed, 0, -1).map((m) => m.member) : []),
  ]
  for (const id of ids) removeJobKeys(redis, keys, id)
  redis.del(keys.wait, keys.prioritized, keys.pc, ...(includeDelayed ? [keys.delayed] : []))
}
