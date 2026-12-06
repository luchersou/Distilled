import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RespParser } from '../src/index.ts'
import { startServer } from './helpers.ts'

let dir: string
let aofPath: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'redis-model-'))
  aofPath = join(dir, 'appendonly.aof')
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

/** The commands currently in the AOF. */
function readAof(): string[][] {
  const parser = new RespParser()
  parser.feed(readFileSync(aofPath))
  const commands: string[][] = []
  for (let argv = parser.nextCommand(); argv !== undefined; argv = parser.nextCommand()) commands.push(argv)
  return commands
}

describe('append-only file', () => {
  it('restores the dataset after a restart by replaying commands', async () => {
    const first = await startServer({ aofPath })
    const redis = await first.connect()
    await redis.send('SET', 'name', 'redis')
    await redis.send('RPUSH', 'list', 'a', 'b')
    await redis.send('ZADD', 'z', 1, 'one')
    await redis.send('SELECT', 2)
    await redis.send('HSET', 'h', 'f', 'v')
    await first.stop()

    const second = await startServer({ aofPath })
    const restored = await second.connect()
    expect(await restored.send('GET', 'name')).toBe('redis')
    expect(await restored.send('LRANGE', 'list', 0, -1)).toEqual(['a', 'b'])
    expect(await restored.send('ZSCORE', 'z', 'one')).toBe('1')
    await restored.send('SELECT', 2)
    expect(await restored.send('HGET', 'h', 'f')).toBe('v')
    await second.stop()
  })

  it('logs only writes that changed data, with a SELECT on database switches', async () => {
    const server = await startServer({ aofPath })
    const redis = await server.connect()
    await redis.send('SET', 'k', 'v')
    await redis.send('GET', 'k') // read: not logged
    await redis.send('SET', 'k', 'other', 'NX') // no-op: not logged
    await redis.send('DEL', 'missing') // no-op: not logged
    await redis.send('SELECT', 1)
    await redis.send('INCR', 'n')
    await server.stop()

    expect(readAof()).toEqual([['SELECT', '0'], ['SET', 'k', 'v'], ['SELECT', '1'], ['INCR', 'n']])
  })

  it('logs relative TTLs as absolute timestamps', async () => {
    const server = await startServer({ aofPath })
    const redis = await server.connect()
    const now = server.clock.now
    await redis.send('SET', 'a', 'v', 'EX', 10)
    await redis.send('SET', 'b', 'v')
    await redis.send('EXPIRE', 'b', 5)
    await server.stop()

    expect(readAof().slice(1)).toEqual([
      ['SET', 'a', 'v', 'PXAT', String(now + 10_000)],
      ['SET', 'b', 'v'],
      ['PEXPIREAT', 'b', String(now + 5_000)],
    ])
  })

  it('logs a DEL when a key expires, so a replay does not resurrect it', async () => {
    const server = await startServer({ aofPath })
    const redis = await server.connect()
    await redis.send('SET', 'session', 'x', 'PX', 100)
    server.clock.now += 100
    expect(await redis.send('GET', 'session')).toBeNull()
    await server.stop()

    expect(readAof().at(-1)).toEqual(['DEL', 'session'])
  })

  it('ignores and trims a command cut in half by a crash', async () => {
    const server = await startServer({ aofPath })
    await (await server.connect()).send('SET', 'safe', 'yes')
    await server.stop()
    appendFileSync(aofPath, '*3\r\n$3\r\nSET\r\n$4\r\nlost') // crash mid-write

    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const restarted = await startServer({ aofPath })
    const redis = await restarted.connect()
    expect(await redis.send('GET', 'safe')).toBe('yes')
    expect(await redis.send('DBSIZE')).toBe(1)
    await redis.send('SET', 'after', 'restart')
    await restarted.stop()
    vi.restoreAllMocks()

    expect(readAof().map(([, key]) => key)).toEqual(['0', 'safe', '0', 'after'])
  })
})
