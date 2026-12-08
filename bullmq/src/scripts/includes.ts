/**
 * Building blocks shared by the scripts.
 *
 * In the original these are the files in `src/commands/includes/`, pasted
 * into each Lua script by a loader before it is sent to Redis. Every
 * function here runs *inside* a script, so it can read and write freely:
 * nothing else touches the store until the script returns.
 */
import type { MemoryRedis } from '../redis/memory-redis.ts'
import { queueKeysFor, splitJobKey, type QueueKeys } from '../queue-keys.ts'

/**
 * Delayed jobs are scored `timestamp * 0x1000 + n`. The low 12 bits keep
 * jobs due in the same millisecond in the order they were added.
 */
export const DELAY_FACTOR = 0x1000
/**
 * Prioritized jobs are scored `priority * 2^32 + counter`, so a lower number
 * runs first and jobs of the same priority stay FIFO.
 */
export const PRIORITY_FACTOR = 0x100000000

/** What the scripts return when something is wrong. The caller turns them into errors. */
export const ErrorCode = {
  JobNotExist: -1,
  JobLockNotExist: -2,
  JobNotInState: -3,
  JobPendingDependencies: -4,
  ParentJobNotExist: -5,
  JobLockMismatch: -6,
} as const

const DEFAULT_MAX_EVENTS = 10_000

/** XADD to the queue's event stream, trimmed to `maxLenEvents` entries. */
export function emit(redis: MemoryRedis, keys: QueueKeys, fields: Record<string, string>): string {
  const maxEvents = Number(redis.hget(keys.meta, 'opts.maxLenEvents') ?? DEFAULT_MAX_EVENTS)
  return redis.xadd(keys.events, fields, maxEvents)
}

/**
 * A paused queue keeps its jobs in `wait`, but no worker may take them.
 * A queue with a global concurrency is "maxed" when that many jobs are active,
 * whichever workers run them.
 */
export function isQueuePausedOrMaxed(redis: MemoryRedis, keys: QueueKeys): boolean {
  if (redis.hget(keys.meta, 'paused') !== null) return true
  const concurrency = redis.hget(keys.meta, 'concurrency')
  return concurrency !== null && redis.llen(keys.active) >= Number(concurrency)
}

/**
 * The marker is how a blocked worker learns that there is work. Workers wait
 * on `BZPOPMIN marker`; member "0" with score 0 means "a job is ready now".
 * No marker is added while the queue is paused, so idle workers stay asleep.
 */
export function addBaseMarkerIfNeeded(redis: MemoryRedis, keys: QueueKeys, isPausedOrMaxed: boolean): void {
  if (!isPausedOrMaxed) redis.zadd(keys.marker, 0, '0')
}

/** Member "1" scored with the time the next delayed job is due: "wake me then". */
export function addDelayMarkerIfNeeded(redis: MemoryRedis, keys: QueueKeys): void {
  const next = getNextDelayedTimestamp(redis, keys)
  if (next !== undefined) redis.zadd(keys.marker, next, '1')
}

export function getNextDelayedTimestamp(redis: MemoryRedis, keys: QueueKeys): number | undefined {
  const first = redis.zrange(keys.delayed, 0, 0)[0]
  return first === undefined ? undefined : Math.floor(first.score / DELAY_FACTOR)
}

/** The score for a job due at `timestamp + delay`, after any job already due in that millisecond. */
export function getDelayedScore(
  redis: MemoryRedis,
  keys: QueueKeys,
  timestamp: number,
  delay: number,
): { score: number; delayedTimestamp: number } {
  const delayedTimestamp = timestamp + Math.max(delay, 0)
  const minScore = delayedTimestamp * DELAY_FACTOR
  const maxScore = (delayedTimestamp + 1) * DELAY_FACTOR - 1
  const last = redis.zrangebyscore(keys.delayed, minScore, maxScore).at(-1)
  if (last === undefined) return { score: minScore, delayedTimestamp }
  return { score: Math.min(last.score + 1, maxScore), delayedTimestamp }
}

export function getPriorityScore(redis: MemoryRedis, keys: QueueKeys, priority: number): number {
  const counter = redis.incr(keys.pc)
  return priority * PRIORITY_FACTOR + (counter % PRIORITY_FACTOR)
}

/**
 * `LPUSH` puts a job at the back of the line (workers pop from the tail);
 * `RPUSH` puts it at the front, which is what `lifo` and retries use.
 */
export function addJobInTargetList(
  redis: MemoryRedis,
  keys: QueueKeys,
  push: 'lpush' | 'rpush',
  isPausedOrMaxed: boolean,
  jobId: string,
): void {
  redis[push](keys.wait, jobId)
  addBaseMarkerIfNeeded(redis, keys, isPausedOrMaxed)
}

export function addJobWithPriority(
  redis: MemoryRedis,
  keys: QueueKeys,
  priority: number,
  isPausedOrMaxed: boolean,
  jobId: string,
): void {
  redis.zadd(keys.prioritized, getPriorityScore(redis, keys, priority), jobId)
  addBaseMarkerIfNeeded(redis, keys, isPausedOrMaxed)
}

/** Puts a job in `wait` or `prioritized`, depending on its priority. */
export function addJobToWaitOrPrioritized(
  redis: MemoryRedis,
  keys: QueueKeys,
  jobId: string,
  push: 'lpush' | 'rpush' = 'lpush',
): void {
  const priority = Number(redis.hget(keys.job(jobId), 'priority') ?? 0)
  const isPausedOrMaxed = isQueuePausedOrMaxed(redis, keys)
  if (priority === 0) addJobInTargetList(redis, keys, push, isPausedOrMaxed, jobId)
  else addJobWithPriority(redis, keys, priority, isPausedOrMaxed, jobId)
}

/**
 * Moves every delayed job that is due to `wait` or `prioritized`.
 *
 * Nothing runs on a timer inside Redis, so a delayed job does not move by
 * itself. Instead, every script that looks for work (`moveToActive`,
 * `retryJob`...) promotes the due jobs first. The delay marker makes sure
 * some worker wakes up and runs one of those scripts in time.
 */
export function promoteDelayedJobs(redis: MemoryRedis, keys: QueueKeys, now: number): void {
  const due = redis.zrangebyscore(keys.delayed, 0, (now + 1) * DELAY_FACTOR - 1, 1000)
  if (due.length === 0) return
  const isPausedOrMaxed = isQueuePausedOrMaxed(redis, keys)
  for (const { member: jobId } of due) {
    redis.zrem(keys.delayed, jobId)
    const priority = Number(redis.hget(keys.job(jobId), 'priority') ?? 0)
    if (priority === 0) redis.lpush(keys.wait, jobId)
    else redis.zadd(keys.prioritized, getPriorityScore(redis, keys, priority), jobId)
    redis.hset(keys.job(jobId), { delay: '0' })
    emit(redis, keys, { event: 'waiting', jobId, prev: 'delayed' })
  }
  addBaseMarkerIfNeeded(redis, keys, isPausedOrMaxed)
}

/**
 * A worker may change a job only while it holds the job's lock. The token
 * proves it: if the lock expired (the worker was too slow, or presumed dead)
 * or another worker now owns the job, the change is refused.
 */
export function removeLock(redis: MemoryRedis, keys: QueueKeys, jobId: string, token: string): number {
  const lockKey = `${keys.job(jobId)}:lock`
  const owner = redis.get(lockKey)
  if (owner === null) return ErrorCode.JobLockNotExist
  if (owner !== token) return ErrorCode.JobLockMismatch
  redis.del(lockKey)
  redis.srem(keys.stalled, jobId)
  return 0
}

export function removeJobKeys(redis: MemoryRedis, keys: QueueKeys, jobId: string): void {
  const jobKey = keys.job(jobId)
  redis.del(jobKey, `${jobKey}:lock`, `${jobKey}:dependencies`, `${jobKey}:processed`)
}

/**
 * `removeOnComplete` / `removeOnFail`. Without them, `completed` and
 * `failed` grow forever, and so does Redis's memory.
 */
export interface KeepJobs {
  /** Keep at most this many. 0 removes the job as soon as it finishes. */
  readonly count?: number
  /** Remove jobs that finished more than `age` seconds ago. */
  readonly age?: number
}

export function removeOldJobs(redis: MemoryRedis, keys: QueueKeys, set: string, keep: KeepJobs, now: number): void {
  if (keep.age !== undefined) {
    for (const { member } of redis.zrangebyscore(set, -Infinity, now - keep.age * 1000)) {
      redis.zrem(set, member)
      removeJobKeys(redis, keys, member)
    }
  }
  if (keep.count !== undefined && keep.count > 0) {
    // Newest first; everything after the first `count` goes.
    for (const { member } of redis.zrange(set, keep.count, -1, { rev: true })) {
      redis.zrem(set, member)
      removeJobKeys(redis, keys, member)
    }
  }
}

/**
 * A parent job in a flow sits in `waiting-children` until the set
 * `<parent>:dependencies` is empty. The last child to complete moves it,
 * inside the same script that completed the child, so there is no moment
 * where all children are done and the parent is still stuck.
 */
export function moveParentToWaitIfNeeded(redis: MemoryRedis, parentKey: string, now: number): void {
  const { queueKey, jobId: parentId } = splitJobKey(parentKey)
  const parentKeys = queueKeysFor(queueKey)
  if (redis.scard(`${parentKey}:dependencies`) > 0) return
  if (redis.zscore(parentKeys.waitingChildren, parentId) === null) return

  redis.zrem(parentKeys.waitingChildren, parentId)
  const delay = Number(redis.hget(parentKey, 'delay') ?? 0)
  if (delay > 0) {
    const { score, delayedTimestamp } = getDelayedScore(redis, parentKeys, now, delay)
    redis.zadd(parentKeys.delayed, score, parentId)
    emit(redis, parentKeys, { event: 'delayed', jobId: parentId, delay: String(delayedTimestamp) })
    addDelayMarkerIfNeeded(redis, parentKeys)
  } else {
    addJobToWaitOrPrioritized(redis, parentKeys, parentId, 'rpush')
    emit(redis, parentKeys, { event: 'waiting', jobId: parentId, prev: 'waiting-children' })
  }
}

/** `failParentOnFailure`: a child that fails for good takes its parent down with it. */
export function failParent(redis: MemoryRedis, parentKey: string, childKey: string, now: number): void {
  const { queueKey, jobId: parentId } = splitJobKey(parentKey)
  const parentKeys = queueKeysFor(queueKey)
  if (redis.zrem(parentKeys.waitingChildren, parentId) === 0) return

  const failedReason = `child ${childKey} failed`
  redis.zadd(parentKeys.failed, now, parentId)
  redis.hset(parentKey, { failedReason, finishedOn: String(now) })
  emit(redis, parentKeys, { event: 'failed', jobId: parentId, failedReason, prev: 'waiting-children' })

  const grandparent = redis.hget(parentKey, 'parentKey')
  const opts = JSON.parse(redis.hget(parentKey, 'opts') ?? '{}') as { failParentOnFailure?: boolean }
  if (grandparent !== null && opts.failParentOnFailure) failParent(redis, grandparent, parentKey, now)
}
