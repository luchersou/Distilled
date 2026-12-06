import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { RedisClient } from '../src/index.ts'
import { rawExchange, startServer } from './helpers.ts'

let ctx: Awaited<ReturnType<typeof startServer>>
let redis: RedisClient

beforeEach(async () => {
  ctx = await startServer({ encodingLimits: { hashMaxListpackEntries: 4, hashMaxListpackValue: 16, setMaxIntsetEntries: 4 } })
  redis = await ctx.connect()
})
afterEach(() => ctx.stop())

describe('connection', () => {
  it('answers PING and ECHO', async () => {
    expect(await redis.send('PING')).toBe('PONG')
    expect(await redis.send('PING', 'hi')).toBe('hi')
    expect(await redis.send('ECHO', 'hello')).toBe('hello')
  })

  it('rejects unknown commands and wrong arity', async () => {
    await expect(redis.send('NOPE', 'a')).rejects.toThrow("ERR unknown command 'NOPE', with args beginning with: 'a'")
    await expect(redis.send('GET')).rejects.toThrow("ERR wrong number of arguments for 'get' command")
    await expect(redis.send('GET', 'a', 'b')).rejects.toThrow('wrong number of arguments')
  })

  it('isolates databases with SELECT', async () => {
    await redis.send('SET', 'k', 'in-db-0')
    expect(await redis.send('SELECT', 1)).toBe('OK')
    expect(await redis.send('GET', 'k')).toBeNull()
    expect(await redis.send('DBSIZE')).toBe(0)
    await expect(redis.send('SELECT', 99)).rejects.toThrow('DB index is out of range')
  })

  it('runs pipelined commands in order', async () => {
    const replies = await redis.pipeline([['SET', 'n', 1], ['INCR', 'n'], ['INCR', 'n'], ['GET', 'n'], ['NOPE']])
    expect(replies.slice(0, 4)).toEqual(['OK', 2, 3, '3'])
    expect(replies[4]).toBeInstanceOf(Error)
  })

  it('handles commands split across TCP packets and inline commands', async () => {
    const reply = await rawExchange(ctx.port, ['*3\r\n$3\r\nSET\r\n$1\r\nk', '\r\n$2\r\nhi\r\n', 'GET k\r\n'], 13)
    expect(reply).toBe('+OK\r\n$2\r\nhi\r\n')
  })

  it('closes the connection on a protocol error', async () => {
    const reply = await rawExchange(ctx.port, ['*1\r\n$abc\r\n'], 10)
    expect(reply).toMatch(/^-ERR Protocol error/)
  })
})

describe('strings', () => {
  it('gets, sets and appends', async () => {
    expect(await redis.send('GET', 'greeting')).toBeNull()
    expect(await redis.send('SET', 'greeting', 'hello')).toBe('OK')
    expect(await redis.send('APPEND', 'greeting', ' world')).toBe(11)
    expect(await redis.send('GET', 'greeting')).toBe('hello world')
    expect(await redis.send('STRLEN', 'greeting')).toBe(11)
  })

  it('supports NX and XX', async () => {
    expect(await redis.send('SET', 'k', 'a', 'XX')).toBeNull()
    expect(await redis.send('SET', 'k', 'a', 'NX')).toBe('OK')
    expect(await redis.send('SET', 'k', 'b', 'NX')).toBeNull()
    expect(await redis.send('GET', 'k')).toBe('a')
  })

  it('increments integers with 64-bit range checks', async () => {
    expect(await redis.send('INCR', 'counter')).toBe(1)
    expect(await redis.send('INCRBY', 'counter', 10)).toBe(11)
    expect(await redis.send('DECRBY', 'counter', 20)).toBe(-9)
    await redis.send('SET', 'big', '9223372036854775807')
    await expect(redis.send('INCR', 'big')).rejects.toThrow('overflow')
    await redis.send('SET', 'word', 'abc')
    await expect(redis.send('INCR', 'word')).rejects.toThrow('not an integer')
  })

  it('reports string encodings', async () => {
    await redis.send('SET', 'n', '12345')
    await redis.send('SET', 's', 'short')
    await redis.send('SET', 'l', 'x'.repeat(100))
    expect(await redis.send('OBJECT', 'ENCODING', 'n')).toBe('int')
    expect(await redis.send('OBJECT', 'ENCODING', 's')).toBe('embstr')
    expect(await redis.send('OBJECT', 'ENCODING', 'l')).toBe('raw')
  })
})

describe('keys and expiration', () => {
  it('deletes, checks existence and reports types', async () => {
    await redis.send('SET', 'a', '1')
    await redis.send('RPUSH', 'b', 'x')
    expect(await redis.send('EXISTS', 'a', 'b', 'c')).toBe(2)
    expect(await redis.send('TYPE', 'b')).toBe('list')
    expect(await redis.send('TYPE', 'c')).toBe('none')
    expect(await redis.send('DEL', 'a', 'b', 'c')).toBe(2)
    expect(await redis.send('DBSIZE')).toBe(0)
  })

  it('expires keys based on the clock', async () => {
    await redis.send('SET', 'session', 'abc', 'EX', 10)
    expect(await redis.send('TTL', 'session')).toBe(10)

    ctx.clock.now += 9_000
    expect(await redis.send('PTTL', 'session')).toBe(1000)
    expect(await redis.send('GET', 'session')).toBe('abc')

    ctx.clock.now += 1_000
    expect(await redis.send('GET', 'session')).toBeNull()
    expect(await redis.send('TTL', 'session')).toBe(-2)
  })

  it('sets, removes and clears TTLs', async () => {
    await redis.send('SET', 'k', 'v')
    expect(await redis.send('TTL', 'k')).toBe(-1)
    expect(await redis.send('EXPIRE', 'k', 100)).toBe(1)
    expect(await redis.send('PERSIST', 'k')).toBe(1)
    expect(await redis.send('TTL', 'k')).toBe(-1)

    await redis.send('EXPIRE', 'k', 100)
    await redis.send('SET', 'k', 'new value') // a plain SET drops the TTL
    expect(await redis.send('TTL', 'k')).toBe(-1)

    expect(await redis.send('EXPIRE', 'k', -1)).toBe(1) // a TTL in the past deletes now
    expect(await redis.send('EXISTS', 'k')).toBe(0)
  })

  it('removes expired keys in the background, without them being read', async () => {
    for (let i = 0; i < 50; i++) await redis.send('SET', `temp:${i}`, 'x', 'PX', 100)
    ctx.clock.now += 100

    // DBSIZE counts keys without touching them; the cron (10 Hz) must do the cleanup.
    await expect.poll(() => redis.send('DBSIZE'), { timeout: 3000 }).toBe(0)
  })
})

describe('lists', () => {
  it('pushes, pops and ranges', async () => {
    expect(await redis.send('RPUSH', 'l', 'a', 'b')).toBe(2)
    expect(await redis.send('LPUSH', 'l', 'y', 'z')).toBe(4)
    expect(await redis.send('LRANGE', 'l', 0, -1)).toEqual(['z', 'y', 'a', 'b'])
    expect(await redis.send('LRANGE', 'l', -2, 100)).toEqual(['a', 'b'])
    expect(await redis.send('LPOP', 'l')).toBe('z')
    expect(await redis.send('RPOP', 'l')).toBe('b')
    expect(await redis.send('LLEN', 'l')).toBe(2)
  })

  it('deletes the key when the last element is removed', async () => {
    await redis.send('RPUSH', 'l', 'only')
    await redis.send('LPOP', 'l')
    expect(await redis.send('EXISTS', 'l')).toBe(0)
  })

  it('refuses to operate on another type', async () => {
    await redis.send('SET', 's', 'v')
    await expect(redis.send('LPUSH', 's', 'x')).rejects.toThrow('WRONGTYPE')
    await expect(redis.send('GET', 'missing-is-fine')).resolves.toBeNull()
  })
})

describe('hashes', () => {
  it('sets, gets and deletes fields', async () => {
    expect(await redis.send('HSET', 'user', 'name', 'Ada', 'lang', 'en')).toBe(2)
    expect(await redis.send('HSET', 'user', 'lang', 'pt')).toBe(0)
    expect(await redis.send('HGET', 'user', 'lang')).toBe('pt')
    expect(await redis.send('HGETALL', 'user')).toEqual(['name', 'Ada', 'lang', 'pt'])
    expect(await redis.send('HDEL', 'user', 'name', 'nope')).toBe(1)
    expect(await redis.send('HLEN', 'user')).toBe(1)
    await expect(redis.send('HSET', 'user', 'odd')).rejects.toThrow('wrong number of arguments')
  })

  it('converts from listpack to hashtable when it grows', async () => {
    await redis.send('HSET', 'h', 'f1', 'v', 'f2', 'v', 'f3', 'v', 'f4', 'v')
    expect(await redis.send('OBJECT', 'ENCODING', 'h')).toBe('listpack')
    await redis.send('HSET', 'h', 'f5', 'v')
    expect(await redis.send('OBJECT', 'ENCODING', 'h')).toBe('hashtable')
    expect(await redis.send('HLEN', 'h')).toBe(5)
    expect(await redis.send('HGET', 'h', 'f1')).toBe('v')
  })

  it('converts when a value is too long', async () => {
    await redis.send('HSET', 'h', 'f', 'x'.repeat(17))
    expect(await redis.send('OBJECT', 'ENCODING', 'h')).toBe('hashtable')
  })
})

describe('sets', () => {
  it('adds, removes and checks members', async () => {
    expect(await redis.send('SADD', 's', 'a', 'b', 'a')).toBe(2)
    expect(await redis.send('SISMEMBER', 's', 'a')).toBe(1)
    expect(await redis.send('SREM', 's', 'a', 'z')).toBe(1)
    expect(await redis.send('SMEMBERS', 's')).toEqual(['b'])
    expect(await redis.send('SCARD', 's')).toBe(1)
  })

  it('stores integers as a sorted intset until it must convert', async () => {
    await redis.send('SADD', 'ids', 30, 10, 20)
    expect(await redis.send('OBJECT', 'ENCODING', 'ids')).toBe('intset')
    expect(await redis.send('SMEMBERS', 'ids')).toEqual(['10', '20', '30'])

    await redis.send('SADD', 'ids', 'not-a-number')
    expect(await redis.send('OBJECT', 'ENCODING', 'ids')).toBe('hashtable')
    expect(((await redis.send('SMEMBERS', 'ids')) as string[]).sort()).toEqual(['10', '20', '30', 'not-a-number'])

    await redis.send('SADD', 'many', 1, 2, 3, 4)
    expect(await redis.send('OBJECT', 'ENCODING', 'many')).toBe('intset')
    await redis.send('SADD', 'many', 5)
    expect(await redis.send('OBJECT', 'ENCODING', 'many')).toBe('hashtable')
  })
})

describe('sorted sets', () => {
  it('orders by score and answers rank and range queries', async () => {
    expect(await redis.send('ZADD', 'board', 100, 'ann', 50, 'bob', 75, 'cid')).toBe(3)
    expect(await redis.send('ZRANGE', 'board', 0, -1)).toEqual(['bob', 'cid', 'ann'])
    expect(await redis.send('ZRANGE', 'board', 0, 0, 'WITHSCORES')).toEqual(['bob', '50'])
    expect(await redis.send('ZRANK', 'board', 'ann')).toBe(2)
    expect(await redis.send('ZSCORE', 'board', 'cid')).toBe('75')
    expect(await redis.send('ZCARD', 'board')).toBe(3)
    expect(await redis.send('OBJECT', 'ENCODING', 'board')).toBe('skiplist')
  })

  it('moves a member when its score changes', async () => {
    await redis.send('ZADD', 'board', 1, 'a', 2, 'b')
    expect(await redis.send('ZADD', 'board', 3, 'a')).toBe(0)
    expect(await redis.send('ZRANGE', 'board', 0, -1)).toEqual(['b', 'a'])
    expect(await redis.send('ZREM', 'board', 'a', 'b')).toBe(2)
    expect(await redis.send('EXISTS', 'board')).toBe(0)
  })

  it('accepts infinite scores and rejects invalid ones atomically', async () => {
    await redis.send('ZADD', 'z', '-inf', 'low', '+inf', 'high', '1.5', 'mid')
    expect(await redis.send('ZRANGE', 'z', 0, -1, 'WITHSCORES')).toEqual(['low', '-inf', 'mid', '1.5', 'high', 'inf'])
    await expect(redis.send('ZADD', 'z', 1, 'new', 'abc', 'bad')).rejects.toThrow('not a valid float')
    expect(await redis.send('ZSCORE', 'z', 'new')).toBeNull()
  })
})
