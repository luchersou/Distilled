/**
 * The scripts, called directly on the store: each test sets up keys, runs a
 * script and looks at the keys afterwards, as one would test a Lua script.
 */
import { beforeEach, describe, expect, it } from 'vitest'
import { DELAY_FACTOR, ErrorCode, MemoryRedis, queueKeys, type JobsOptions } from '../src/index.ts'
import { addJob } from '../src/scripts/add-job.ts'
import { moveToActive, type MoveToActiveArgs } from '../src/scripts/move-to-active.ts'
import { moveToFinished, type MoveToFinishedArgs } from '../src/scripts/move-to-finished.ts'
import { moveToDelayed, retryJob } from '../src/scripts/retry.ts'
import { extendLocks, moveStalledJobsToWait } from '../src/scripts/stalled.ts'
import { getState, pause } from '../src/scripts/queue-ops.ts'
import { advance, useFakeTime } from './helpers.ts'

useFakeTime()

const keys = queueKeys('q')
let redis: MemoryRedis

beforeEach(() => {
  redis = new MemoryRedis()
})

function add(name: string, opts: JobsOptions = {}): string {
  return addJob(redis, keys, { name, data: '{}', opts, timestamp: Date.now() }) as string
}

function take(overrides: Partial<MoveToActiveArgs> = {}) {
  return moveToActive(redis, keys, { token: 'token-1', lockDuration: 30_000, now: Date.now(), ...overrides })
}

function finish(jobId: string, overrides: Partial<MoveToFinishedArgs> = {}) {
  return moveToFinished(redis, keys, {
    jobId,
    token: 'token-1',
    target: 'completed',
    value: '"done"',
    now: Date.now(),
    keepJobs: {},
    attempts: 1,
    ...overrides,
  })
}

function events(): string[] {
  return redis.xrange(keys.events).map((e) => e.fields.event!)
}

describe('addJob', () => {
  it('stores the hash, pushes the id to wait, sets the marker and logs the events', () => {
    expect(add('a')).toBe('1')
    expect(redis.hgetall(keys.job('1'))).toMatchObject({ name: 'a', data: '{}', delay: '0', priority: '0' })
    expect(redis.lrange(keys.wait, 0, -1)).toEqual(['1'])
    expect(redis.zrange(keys.marker, 0, -1)).toEqual([{ member: '0', score: 0 }])
    expect(events()).toEqual(['added', 'waiting'])
  })

  it('places jobs by their options: FIFO, LIFO, priority and delay', () => {
    add('a')
    add('b')
    add('front', { lifo: true })
    add('p', { priority: 3 })
    add('d', { delay: 5000 })
    // Workers pop from the tail (the right): front, a, b.
    expect(redis.lrange(keys.wait, 0, -1)).toEqual(['2', '1', '3'])
    expect(redis.zcard(keys.prioritized)).toBe(1)
    expect(redis.zrange(keys.delayed, 0, -1)).toEqual([{ member: '5', score: (Date.now() + 5000) * DELAY_FACTOR }])
  })

  it('keeps jobs due in the same millisecond in insertion order', () => {
    add('a', { delay: 100 })
    add('b', { delay: 100 })
    const [first, second] = redis.zrange(keys.delayed, 0, -1)
    expect([first!.member, second!.member]).toEqual(['1', '2'])
    expect(second!.score).toBe(first!.score + 1)
  })

  it('ignores a second job with the same custom id', () => {
    expect(add('a', { jobId: 'unique' })).toBe('unique')
    expect(add('b', { jobId: 'unique' })).toBe('unique')
    expect(redis.hget(keys.job('unique'), 'name')).toBe('a')
    expect(redis.llen(keys.wait)).toBe(1)
    expect(events().at(-1)).toBe('duplicated')
  })

  it('refuses a child whose parent does not exist', () => {
    expect(add('child', { parent: { id: '99', queue: 'bull:q' } })).toBe(ErrorCode.ParentJobNotExist)
  })
})

describe('moveToActive', () => {
  it('moves the oldest job to active, locks it and records the start', () => {
    add('a')
    add('b')
    const next = take()
    expect(next.job?.id).toBe('1')
    expect(next.job?.fields).toMatchObject({ name: 'a', ats: '1', processedOn: String(Date.now()) })
    expect(redis.lrange(keys.active, 0, -1)).toEqual(['1'])
    expect(redis.get(`${keys.job('1')}:lock`)).toBe('token-1')
    expect(redis.pttl(`${keys.job('1')}:lock`)).toBe(30_000)
  })

  it('takes plain jobs before prioritized ones, and lower priority numbers first', () => {
    add('low', { priority: 10 })
    add('high', { priority: 1 })
    add('high-2', { priority: 1 })
    add('plain')
    expect([take(), take(), take(), take()].map((n) => n.job?.fields.name)).toEqual(['plain', 'high', 'high-2', 'low'])
  })

  it('promotes delayed jobs that are due, and otherwise says when the next one is', async () => {
    add('d', { delay: 1000 })
    expect(take()).toEqual({ rateLimitDelay: 0, delayUntil: Date.now() + 1000 })
    await advance(1000)
    expect(take().job?.id).toBe('1')
    expect(redis.hget(keys.job('1'), 'delay')).toBe('0')
  })

  it('hands out nothing while the queue is paused', () => {
    add('a')
    pause(redis, keys, true)
    expect(redis.exists(keys.marker)).toBe(false)
    expect(take().job).toBeUndefined()
    pause(redis, keys, false)
    expect(take().job?.id).toBe('1')
  })

  it('respects a global concurrency across all workers', () => {
    add('a')
    add('b')
    redis.hset(keys.meta, { concurrency: '1' })
    expect(take().job?.id).toBe('1')
    expect(take({ token: 'other-worker' }).job).toBeUndefined()
  })

  it('rate limits: at most max jobs per window, then reports the time left', async () => {
    for (let i = 0; i < 3; i++) add('a')
    const limiter = { max: 2, duration: 1000 }
    expect(take({ limiter }).job).toBeDefined()
    await advance(100)
    expect(take({ limiter }).job).toBeDefined()
    expect(take({ limiter })).toEqual({ rateLimitDelay: 900, delayUntil: 0 })
    await advance(900)
    expect(take({ limiter }).job).toBeDefined()
  })
})

describe('moveToFinished', () => {
  it('releases the lock, records the result and logs completed', () => {
    add('a')
    take()
    expect(finish('1')).toBe(0)
    expect(redis.exists(`${keys.job('1')}:lock`)).toBe(false)
    expect(redis.llen(keys.active)).toBe(0)
    expect(redis.zscore(keys.completed, '1')).toBe(Date.now())
    expect(redis.hgetall(keys.job('1'))).toMatchObject({ returnvalue: '"done"', atm: '1', finishedOn: String(Date.now()) })
    expect(events().slice(-2)).toEqual(['completed', 'drained'])
  })

  it('refuses a worker whose lock expired or was taken over', async () => {
    add('a')
    take()
    expect(finish('1', { token: 'someone-else' })).toBe(ErrorCode.JobLockMismatch)
    await advance(30_000)
    expect(finish('1')).toBe(ErrorCode.JobLockNotExist)
    expect(getState(redis, keys, '1')).toBe('active')
  })

  it('fetches the next job in the same step', () => {
    add('a')
    add('b')
    take()
    const next = finish('1', { fetchNext: { token: 'token-2', lockDuration: 30_000, now: Date.now() } })
    expect(next).toMatchObject({ job: { id: '2' } })
    expect(redis.get(`${keys.job('2')}:lock`)).toBe('token-2')
  })

  it('removeOnComplete: true deletes the job, a count keeps the newest ones', async () => {
    add('a')
    take()
    finish('1', { keepJobs: { count: 0 } })
    expect(redis.exists(keys.job('1'))).toBe(false)

    for (let i = 0; i < 3; i++) {
      add('b')
      take()
      finish(String(i + 2), { keepJobs: { count: 2 } })
      await advance(1)
    }
    expect(redis.zrange(keys.completed, 0, -1).map((m) => m.member)).toEqual(['3', '4'])
    expect(redis.exists(keys.job('2'))).toBe(false)
  })

  it('removes finished jobs older than the max age', async () => {
    add('a')
    take()
    finish('1', { keepJobs: { age: 60 } })
    await advance(61_000)
    add('b')
    take()
    finish('2', { keepJobs: { age: 60 } })
    expect(redis.zrange(keys.completed, 0, -1).map((m) => m.member)).toEqual(['2'])
  })

  it('logs retries-exhausted when the last attempt fails', () => {
    add('a')
    take()
    finish('1', { target: 'failed', value: 'boom', attempts: 1 })
    expect(redis.hget(keys.job('1'), 'failedReason')).toBe('boom')
    expect(events()).toContain('retries-exhausted')
  })
})

describe('retries', () => {
  it('retryJob puts the job back in wait and counts the attempt', () => {
    add('a')
    take()
    expect(retryJob(redis, keys, { jobId: '1', token: 'token-1', now: Date.now(), lifo: false })).toBe(0)
    expect(redis.lrange(keys.wait, 0, -1)).toEqual(['1'])
    expect(redis.hget(keys.job('1'), 'atm')).toBe('1')
    expect(redis.exists(`${keys.job('1')}:lock`)).toBe(false)
  })

  it('moveToDelayed schedules the next attempt and sets the delay marker', () => {
    add('a')
    take()
    redis.del(keys.marker)
    expect(moveToDelayed(redis, keys, { jobId: '1', token: 'token-1', now: Date.now(), delay: 2000 })).toBe(0)
    expect(redis.zscore(keys.delayed, '1')).toBe((Date.now() + 2000) * DELAY_FACTOR)
    expect(redis.zrange(keys.marker, 0, -1)).toEqual([{ member: '1', score: Date.now() + 2000 }])
  })
})

describe('stalled jobs', () => {
  const args = () => ({ maxStalledCount: 1, stalledInterval: 30_000, now: Date.now() })

  it('needs two rounds: the first marks active jobs, the second recovers the ones without a lock', async () => {
    add('a')
    take()
    expect(moveStalledJobsToWait(redis, keys, args())).toEqual({ stalled: [], failed: [] })
    expect(redis.smembers(keys.stalled)).toEqual(['1'])

    await advance(30_000) // the lock expired, and the check key with it
    expect(moveStalledJobsToWait(redis, keys, args())).toEqual({ stalled: ['1'], failed: [] })
    expect(redis.lrange(keys.wait, 0, -1)).toEqual(['1'])
    expect(redis.hget(keys.job('1'), 'stc')).toBe('1')
    expect(events().slice(-2)).toEqual(['waiting', 'stalled'])
  })

  it('leaves a job alone while its lock is renewed', async () => {
    add('a')
    take()
    moveStalledJobsToWait(redis, keys, args())
    await advance(20_000)
    expect(extendLocks(redis, keys, [{ jobId: '1', token: 'token-1' }], 30_000)).toEqual([])
    expect(redis.smembers(keys.stalled)).toEqual([]) // renewing clears the suspicion
    await advance(10_000)
    expect(moveStalledJobsToWait(redis, keys, args()).stalled).toEqual([])
    expect(getState(redis, keys, '1')).toBe('active')
  })

  it('runs at most once per interval, whichever worker asks', () => {
    add('a')
    take()
    moveStalledJobsToWait(redis, keys, args())
    redis.del(`${keys.job('1')}:lock`)
    expect(moveStalledJobsToWait(redis, keys, args()).stalled).toEqual([])
  })

  it('fails a job that stalled more than maxStalledCount times', async () => {
    add('a')
    for (let round = 0; round < 2; round++) {
      take()
      await advance(30_000)
      moveStalledJobsToWait(redis, keys, args()) // marks it
      await advance(30_000)
      moveStalledJobsToWait(redis, keys, args()) // recovers it, or fails it the second time
    }
    expect(getState(redis, keys, '1')).toBe('failed')
    expect(redis.hget(keys.job('1'), 'failedReason')).toBe('job stalled more than allowable limit')
  })

  it('extendLocks reports the locks that are gone or owned by another worker', () => {
    add('a')
    add('b')
    take()
    take({ token: 'token-2' })
    expect(
      extendLocks(redis, keys, [{ jobId: '1', token: 'token-1' }, { jobId: '2', token: 'wrong' }], 30_000),
    ).toEqual(['2'])
  })
})
