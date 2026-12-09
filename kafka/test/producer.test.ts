import { describe, expect, it } from 'vitest'
import { Producer, murmur2, partitionForKey, type ProducerConfig } from '../src/index.ts'
import { advance, leaderOf, settle, until, useCluster, useFakeTime } from './helpers.ts'

useFakeTime()
const ctx = useCluster()

function producer(config: Partial<ProducerConfig> = {}) {
  return ctx.track(new Producer(ctx.cluster, config))
}

/** Every data batch in a partition's leader log, as arrays of values. */
function batches(partition = 0, topic = 't'): string[][] {
  const leader = leaderOf(ctx.cluster, topic, partition)
  const log = ctx.cluster.broker(leader).logs.get(`${topic}-${partition}`)!
  return [...log.batches()].filter((b) => !b.isControl).map((b) => b.records.map((r) => r.value!))
}

describe('partitioning', () => {
  it('uses the same murmur2 as the Java client (vectors from its tests)', () => {
    expect(murmur2('21')).toBe(-973932308)
    expect(murmur2('foobar')).toBe(-790332482)
    expect(murmur2('a-little-bit-long-string')).toBe(-985981536)
    expect(murmur2('a-little-bit-longer-string')).toBe(-1486304829)
    expect(murmur2('lkjh234lh9fiuh90y23oiuhsafujhadof229phr9h19h89h8')).toBe(-58897971)
    expect(murmur2('abc')).toBe(479470107)
  })

  it('sends records with the same key to the same partition, in order', async () => {
    await settle(ctx.cluster.createTopic('t', { partitions: 4 }))
    const p = producer()
    const sent = await settle(Promise.all(['1', '2', '3'].map((n) => p.send({ topic: 't', key: 'user-42', value: n }))))
    const partition = partitionForKey('user-42', 4)
    expect(sent.map((m) => [m.partition, m.offset])).toEqual([
      [partition, 0],
      [partition, 1],
      [partition, 2],
    ])
  })

  it('sticks keyless records to one partition per batch', async () => {
    await settle(ctx.cluster.createTopic('t', { partitions: 4 }))
    const p = producer()
    const first = await settle(Promise.all(Array.from({ length: 5 }, (_, i) => p.send({ topic: 't', value: `${i}` }))))
    expect(new Set(first.map((m) => m.partition)).size).toBe(1)
    const second = await settle(Promise.all(Array.from({ length: 5 }, (_, i) => p.send({ topic: 't', value: `${i}` }))))
    expect(second[0]!.partition).not.toBe(first[0]!.partition) // the batch was sent: switch
  })

  it('respects an explicit partition', async () => {
    await settle(ctx.cluster.createTopic('t', { partitions: 3 }))
    const meta = await settle(producer().send({ topic: 't', key: 'x', value: 'v', partition: 2 }))
    expect(meta.partition).toBe(2)
  })
})

describe('batching', () => {
  it('records sent within linger.ms travel in one batch', async () => {
    await settle(ctx.cluster.createTopic('t'))
    const p = producer({ lingerMs: 20 })
    await settle(Promise.all(Array.from({ length: 10 }, (_, i) => p.send({ topic: 't', key: 'k', value: `${i}` }))))
    expect(batches()).toEqual([['0', '1', '2', '3', '4', '5', '6', '7', '8', '9']])
  })

  it('a full batch (batch.size) goes without waiting for linger.ms', async () => {
    await settle(ctx.cluster.createTopic('t'))
    const p = producer({ lingerMs: 60_000, batchSize: 200 })
    const sends = Array.from({ length: 6 }, (_, i) => p.send({ topic: 't', key: 'k', value: `${i}`.padEnd(40, '.') }))
    await advance(50)
    expect(batches().length).toBeGreaterThan(0)
    await settle(p.flush())
    await settle(Promise.all(sends))
  })

  it('flush() sends what is waiting and resolves when all is acknowledged', async () => {
    await settle(ctx.cluster.createTopic('t'))
    const p = producer({ lingerMs: 60_000 })
    const sends = [p.send({ topic: 't', key: 'k', value: 'a' }), p.send({ topic: 't', key: 'k', value: 'b' })]
    await advance(100)
    expect(batches()).toEqual([])
    await settle(p.flush())
    expect(batches()).toEqual([['a', 'b']])
    await settle(Promise.all(sends))
  })
})

describe('delivery', () => {
  it('acks=0 does not wait and does not learn the offset', async () => {
    await settle(ctx.cluster.createTopic('t'))
    const meta = await settle(producer({ acks: 0, enableIdempotence: false }).send({ topic: 't', value: 'v' }))
    expect(meta.offset).toBe(-1)
    expect(batches()).toEqual([['v']])
  })

  it('idempotence: a retry after a lost response is not written twice', async () => {
    await settle(ctx.cluster.createTopic('t'))
    const p = producer()
    await settle(p.send({ topic: 't', value: 'warm-up' })) // metadata and producer id are in place
    ctx.cluster.network.loseResponses(1, 1)
    const meta = await settle(p.send({ topic: 't', value: 'once' }))
    expect(meta.offset).toBe(1) // the original offset, returned by the leader to the retry
    expect(batches()).toEqual([['warm-up'], ['once']])
    expect(p.producerId).toBeGreaterThanOrEqual(0)
  })

  it('without idempotence the same retry duplicates the record', async () => {
    await settle(ctx.cluster.createTopic('t'))
    const p = producer({ enableIdempotence: false })
    await settle(p.send({ topic: 't', value: 'warm-up' }))
    ctx.cluster.network.loseResponses(1, 1)
    const meta = await settle(p.send({ topic: 't', value: 'twice' }))
    expect(meta.offset).toBe(2) // the second copy
    expect(batches()).toEqual([['warm-up'], ['twice'], ['twice']])
  })

  it('retries through a leader failover: every record exactly once, in order', async () => {
    await settle(ctx.cluster.createTopic('t'))
    const p = producer({ lingerMs: 0 })
    const sends: Promise<unknown>[] = []
    for (let i = 0; i < 5; i++) sends.push(p.send({ topic: 't', key: 'k', value: `${i}` }))
    await settle(Promise.all(sends))
    await settle(ctx.cluster.stopBroker(1))
    for (let i = 5; i < 10; i++) sends.push(p.send({ topic: 't', key: 'k', value: `${i}` }))
    await settle(Promise.all(sends))
    expect(leaderOf(ctx.cluster, 't')).not.toBe(1)
    expect(batches().flat()).toEqual(['0', '1', '2', '3', '4', '5', '6', '7', '8', '9'])
  })

  it('gives up after delivery.timeout.ms when the partition stays offline', async () => {
    await settle(ctx.cluster.createTopic('t', { replicationFactor: 1 }))
    await settle(ctx.cluster.stopBroker(1))
    await until(() => leaderOf(ctx.cluster, 't') === -1)
    const p = producer({ deliveryTimeoutMs: 2000, enableIdempotence: false })
    await expect(settle(p.send({ topic: 't', value: 'v' }))).rejects.toMatchObject({ retriable: true })
  })

  it('refuses idempotence without acks=all', () => {
    expect(() => new Producer(ctx.cluster, { acks: 1 })).toThrow('acks=all')
  })
})
