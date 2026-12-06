/**
 * A tour of the model: start the server with an AOF, talk to it over TCP,
 * then restart it and watch the data come back.
 * Run it with `npm run example` (Node 24 runs TypeScript files directly).
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RedisClient, RedisServer } from '../src/index.ts'

const dir = mkdtempSync(join(tmpdir(), 'redis-model-example-'))
const aofPath = join(dir, 'appendonly.aof')

// 1. Start a server with persistence on a free port.
let server = new RedisServer({ port: 0, aofPath })
let { port } = await server.listen()
let redis = await RedisClient.connect(port)

// 2. Strings, counters and TTLs.
await redis.send('SET', 'greeting', 'hello')
await redis.send('INCRBY', 'visits', 41)
console.log('INCR visits      ->', await redis.send('INCR', 'visits'))
await redis.send('SET', 'session', 'abc', 'EX', 60)
console.log('TTL session      ->', await redis.send('TTL', 'session'))

// 3. A sorted set: a leaderboard kept in order by the skiplist.
await redis.send('ZADD', 'leaderboard', 3100, 'ana', 2800, 'bruno', 3500, 'carla')
console.log('Top 2            ->', await redis.send('ZRANGE', 'leaderboard', -2, -1, 'WITHSCORES'))

// 4. Encodings change as data grows.
await redis.send('HSET', 'user:1', 'name', 'Ana')
console.log('Small hash       ->', await redis.send('OBJECT', 'ENCODING', 'user:1'))
for (let i = 0; i < 200; i++) await redis.send('HSET', 'user:1', `field${i}`, 'x')
console.log('Big hash         ->', await redis.send('OBJECT', 'ENCODING', 'user:1'))

// 5. Pipelining: three commands, one round trip.
console.log('Pipeline         ->', await redis.pipeline([['PING'], ['GET', 'greeting'], ['ZCARD', 'leaderboard']]))

// 6. A transaction: queued, then applied all at once.
await redis.send('MULTI')
await redis.send('DECRBY', 'visits', 2)
await redis.send('RPUSH', 'log', 'visits adjusted')
console.log('EXEC             ->', await redis.send('EXEC'))

// 7. Pub/Sub between two connections.
const subscriber = await RedisClient.connect(port)
const received = new Promise<string>((resolve) => {
  void subscriber.subscribe(['alerts'], (channel, message) => resolve(`${channel}: ${message}`))
})
await new Promise((r) => setTimeout(r, 20))
await redis.send('PUBLISH', 'alerts', 'deploy finished')
console.log('Message          ->', await received)

// 8. Restart: the AOF is replayed and the data survives.
await subscriber.close()
await redis.close()
await server.close()
const aofCommands = readFileSync(aofPath, 'utf8').split('\r\n').filter((line) => line.startsWith('*')).length
console.log(`\nAOF holds ${aofCommands} commands. Restarting...`)

server = new RedisServer({ port: 0, aofPath })
;({ port } = await server.listen())
redis = await RedisClient.connect(port)
console.log('GET greeting     ->', await redis.send('GET', 'greeting'))
console.log('GET visits       ->', await redis.send('GET', 'visits'))
console.log('LRANGE log       ->', await redis.send('LRANGE', 'log', 0, -1))

await redis.close()
await server.close()
rmSync(dir, { recursive: true, force: true })
