import { describe, expect, it } from 'vitest'
import { MemoryRedis, WrongTypeError } from '../src/index.ts'
import { advance, flush, useFakeTime } from './helpers.ts'

useFakeTime()

describe('data types', () => {
  it('lists push on either end, pop from the tail and remove by value from either side', () => {
    const redis = new MemoryRedis()
    redis.lpush('l', 'a', 'b') // b a
    redis.rpush('l', 'c') // b a c
    expect(redis.lrange('l', 0, -1)).toEqual(['b', 'a', 'c'])
    expect(redis.rpoplpush('l', 'other')).toBe('c')
    expect(redis.lrange('other', 0, -1)).toEqual(['c'])

    redis.rpush('l', 'x', 'b', 'x')
    expect(redis.lrem('l', -1, 'x')).toBe(1) // from the tail
    expect(redis.lrange('l', 0, -1)).toEqual(['b', 'a', 'x', 'b'])
    expect(redis.lrem('l', 0, 'b')).toBe(2) // all of them
    expect(redis.lrange('l', -2, -1)).toEqual(['a', 'x'])
  })

  it('deletes a container when its last element goes, as Redis does', () => {
    const redis = new MemoryRedis()
    redis.lpush('l', 'a')
    redis.rpoplpush('l', 'm')
    redis.sadd('s', 'a')
    redis.srem('s', 'a')
    redis.zadd('z', 1, 'a')
    redis.zpopmin('z')
    redis.hset('h', { f: 'v' })
    redis.hdel('h', 'f')
    expect(['l', 's', 'z', 'h'].map((key) => redis.exists(key))).toEqual([false, false, false, false])
  })

  it('sorted sets order by score, then by member, and update a member in place', () => {
    const redis = new MemoryRedis()
    redis.zadd('z', 2, 'b')
    redis.zadd('z', 1, 'c')
    redis.zadd('z', 2, 'a')
    expect(redis.zrange('z', 0, -1).map((m) => m.member)).toEqual(['c', 'a', 'b'])
    redis.zadd('z', 0, 'b')
    expect(redis.zrange('z', 0, 0)).toEqual([{ member: 'b', score: 0 }])
    expect(redis.zrangebyscore('z', 1, 2).map((m) => m.member)).toEqual(['c', 'a'])
    expect(redis.zrange('z', 0, -1, { rev: true }).map((m) => m.member)).toEqual(['a', 'c', 'b'])
    expect(redis.zcard('z')).toBe(3)
  })

  it('refuses an operation on a key of another type', () => {
    const redis = new MemoryRedis()
    redis.set('k', 'v')
    expect(() => redis.lpush('k', 'a')).toThrow(WrongTypeError)
  })

  it('expires keys lazily, and INCR keeps the TTL while SET clears it', async () => {
    const redis = new MemoryRedis()
    redis.set('lock', 'token', { px: 1000 })
    redis.incr('counter')
    redis.pexpire('counter', 1000)
    redis.incr('counter')
    expect(redis.pttl('counter')).toBe(1000)
    await advance(999)
    expect(redis.get('lock')).toBe('token')
    await advance(1)
    expect(redis.get('lock')).toBeNull()
    expect(redis.pttl('counter')).toBe(-2)

    redis.set('k', 'v', { px: 10 })
    redis.set('k', 'w')
    expect(redis.pttl('k')).toBe(-1)
  })

  it('streams hand out increasing ids, even within one millisecond, and trim to a max length', () => {
    const redis = new MemoryRedis()
    const first = redis.xadd('s', { n: '1' })
    const second = redis.xadd('s', { n: '2' })
    expect(first).toBe('1700000000000-0')
    expect(second).toBe('1700000000000-1')
    expect(redis.xread('s', first).map((e) => e.fields.n)).toEqual(['2'])
    expect(redis.xread('s', '$')).toEqual([])
    redis.xadd('s', { n: '3' }, 2)
    expect(redis.xrange('s').map((e) => e.fields.n)).toEqual(['2', '3'])
  })
})

describe('eval', () => {
  it('runs a script with nothing in between, but other scripts may run between two calls', async () => {
    const redis = new MemoryRedis()
    redis.set('n', '0')
    // Read-then-write in two calls: both clients read 0, one increment is lost.
    const unsafe = async () => {
      const n = await redis.eval((r) => Number(r.get('n')))
      await redis.eval((r) => r.set('n', String(n + 1)))
    }
    await Promise.all([unsafe(), unsafe()])
    expect(redis.get('n')).toBe('1')

    // The same in one script: nothing is lost.
    const safe = () => redis.eval((r) => r.set('n', String(Number(r.get('n')) + 1)))
    await Promise.all([safe(), safe()])
    expect(redis.get('n')).toBe('3')
  })
})

describe('blocking commands', () => {
  it('BZPOPMIN returns at once when there is a member, else waits for one', async () => {
    const redis = new MemoryRedis()
    redis.zadd('m', 0, '0')
    expect(await redis.bzpopmin('m', 1000)).toEqual({ member: '0', score: 0 })

    let result: unknown = 'pending'
    void redis.bzpopmin('m', 1000).then((r) => (result = r))
    await flush()
    expect(result).toBe('pending')
    await redis.eval((r) => r.zadd('m', 5, '1'))
    await flush()
    expect(result).toEqual({ member: '1', score: 5 })
  })

  it('serves the client that waited longest, one member per client', async () => {
    const redis = new MemoryRedis()
    const served: string[] = []
    void redis.bzpopmin('m', 1000).then((r) => r && served.push(`first:${r.member}`))
    void redis.bzpopmin('m', 1000).then((r) => r && served.push(`second:${r.member}`))
    await redis.eval((r) => r.zadd('m', 0, 'a'))
    await flush()
    expect(served).toEqual(['first:a'])
    await redis.eval((r) => r.zadd('m', 0, 'b'))
    await flush()
    expect(served).toEqual(['first:a', 'second:b'])
  })

  it('serves blocked clients only after the script that woke them has finished', async () => {
    const redis = new MemoryRedis()
    let result: unknown = 'pending'
    void redis.bzpopmin('m', 1000).then((r) => (result = r))
    await redis.eval((r) => {
      r.zadd('m', 0, '0')
      r.del('m') // the rest of the script takes it back
    })
    await flush()
    expect(result).toBe('pending')
  })

  it('times out or is aborted with null', async () => {
    const redis = new MemoryRedis()
    const timedOut = redis.bzpopmin('m', 500)
    await advance(500)
    expect(await timedOut).toBeNull()

    const controller = new AbortController()
    const aborted = redis.bzpopmin('m', Infinity, controller.signal)
    controller.abort()
    expect(await aborted).toBeNull()
    // An aborted client leaves the queue and does not swallow the next member.
    await redis.eval((r) => r.zadd('m', 0, 'x'))
    expect(redis.zcard('m')).toBe(1)
  })

  it('XREAD BLOCK returns the entries added after the given id', async () => {
    const redis = new MemoryRedis()
    const lastId = redis.xadd('s', { n: 'old' })
    const read = redis.xreadBlocking('s', lastId, 1000)
    await redis.eval((r) => {
      r.xadd('s', { n: 'a' })
      r.xadd('s', { n: 'b' })
    })
    expect((await read).map((e) => e.fields.n)).toEqual(['a', 'b'])
  })
})
