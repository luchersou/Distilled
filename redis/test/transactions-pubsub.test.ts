import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { RespError, type RedisClient } from '../src/index.ts'
import { startServer } from './helpers.ts'

let ctx: Awaited<ReturnType<typeof startServer>>
let redis: RedisClient

beforeEach(async () => {
  ctx = await startServer()
  redis = await ctx.connect()
})
afterEach(() => ctx.stop())

describe('MULTI / EXEC', () => {
  it('queues commands and runs them together', async () => {
    expect(await redis.send('MULTI')).toBe('OK')
    expect(await redis.send('SET', 'a', 1)).toBe('QUEUED')
    expect(await redis.send('INCR', 'a')).toBe('QUEUED')
    expect(await redis.send('GET', 'a')).toBe('QUEUED')
    expect(await redis.send('EXEC')).toEqual(['OK', 2, '2'])
  })

  it('does not let other clients see a half-applied transaction', async () => {
    const other = await ctx.connect()
    await redis.send('MULTI')
    await redis.send('SET', 'balance:a', 0)
    await redis.send('SET', 'balance:b', 100)
    expect(await other.send('EXISTS', 'balance:a')).toBe(0) // nothing ran yet
    await redis.send('EXEC')
    expect(await other.send('GET', 'balance:b')).toBe('100')
  })

  it('has no rollback: a runtime error does not undo the other commands', async () => {
    await redis.send('SET', 'text', 'abc')
    await redis.send('MULTI')
    await redis.send('INCR', 'text')
    await redis.send('SET', 'after', 'ran')
    const [error, ok] = (await redis.send('EXEC')) as [RespError, string]

    expect(error).toBeInstanceOf(RespError)
    expect(ok).toBe('OK')
    expect(await redis.send('GET', 'after')).toBe('ran')
  })

  it('aborts on errors detected while queueing', async () => {
    await redis.send('MULTI')
    await redis.send('SET', 'k', 'v')
    await expect(redis.send('NOPE')).rejects.toThrow('unknown command')
    await expect(redis.send('EXEC')).rejects.toThrow('EXECABORT')
    expect(await redis.send('EXISTS', 'k')).toBe(0)
  })

  it('discards and validates state', async () => {
    await expect(redis.send('EXEC')).rejects.toThrow('EXEC without MULTI')
    await redis.send('MULTI')
    await expect(redis.send('MULTI')).rejects.toThrow('can not be nested')
    await redis.send('SET', 'k', 'v')
    expect(await redis.send('DISCARD')).toBe('OK')
    expect(await redis.send('EXISTS', 'k')).toBe(0)
  })
})

describe('Pub/Sub', () => {
  it('delivers published messages to every subscriber of the channel', async () => {
    const received: Array<[string, string]> = []
    const subscriber = await ctx.connect()
    expect(await subscriber.subscribe(['news', 'sports'], (channel, message) => received.push([channel, message]))).toEqual([
      ['subscribe', 'news', 1],
      ['subscribe', 'sports', 2],
    ])

    expect(await redis.send('PUBLISH', 'news', 'hello')).toBe(1)
    expect(await redis.send('PUBLISH', 'weather', 'nobody listens')).toBe(0)
    expect(await redis.send('PUBLISH', 'sports', 'goal')).toBe(1)

    await expect.poll(() => received.length).toBe(2)
    expect(received).toEqual([
      ['news', 'hello'],
      ['sports', 'goal'],
    ])
  })

  it('restricts a subscribed connection to pub/sub commands', async () => {
    const subscriber = await ctx.connect()
    await subscriber.subscribe(['news'], () => {})
    await expect(subscriber.send('GET', 'k')).rejects.toThrow("Can't execute 'get'")
    expect(await subscriber.send('PING')).toEqual(['pong', ''])
  })

  it('stops delivering after unsubscribe and when a subscriber disconnects', async () => {
    const subscriber = await ctx.connect()
    await subscriber.subscribe(['news'], () => {})
    expect(await subscriber.send('UNSUBSCRIBE', 'news')).toEqual(['unsubscribe', 'news', 0])
    expect(await redis.send('PUBLISH', 'news', 'x')).toBe(0)

    const leaving = await ctx.connect()
    await leaving.subscribe(['news'], () => {})
    await leaving.close()
    await expect.poll(() => redis.send('PUBLISH', 'news', 'x')).toBe(0)
  })
})
