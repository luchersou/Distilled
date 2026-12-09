import { describe, expect, it } from 'vitest'
import { Cluster, type Acks, type Broker } from '../src/index.ts'
import type { FetchResponse } from '../src/server/broker.ts'
import { NO_PRODUCER_ID, type BatchInput } from '../src/protocol.ts'
import { advance, leaderOf, settle, until, useCluster, useFakeTime } from './helpers.ts'

useFakeTime()
const ctx = useCluster()

function batch(value: string): BatchInput {
  return {
    producerId: NO_PRODUCER_ID,
    producerEpoch: -1,
    baseSequence: -1,
    isTransactional: false,
    isControl: false,
    records: [{ key: 'k', value, timestamp: Date.now() }],
  }
}

/** A produce request sent straight to a broker, as a client would. */
function produce(brokerId: number, value: string, acks: Acks = -1, partition = 0, timeoutMs = 5000) {
  return ctx.cluster.network.send('client', brokerId, (b) => b.produce({ topic: 't', partition }, batch(value), acks, timeoutMs))
}

/** Committed (below the HW) values, read from the current leader as a consumer would. */
async function committedValues(partition = 0): Promise<string[]> {
  const leader = leaderOf(ctx.cluster, 't', partition)
  const [response] = (await ctx.cluster.network.send('client', leader, (b) =>
    b.fetch([{ tp: { topic: 't', partition }, fetchOffset: 0, maxBytes: 1e9 }], { isolation: 'read_uncommitted', maxWaitMs: 0 }),
  )) as [FetchResponse]
  if ('error' in response) throw response.error
  return response.result.batches.flatMap((b) => b.records.map((r) => r.value!))
}

const state = (cluster: Cluster, partition = 0) => cluster.describe('t')[partition]!

describe('topics and leaders', () => {
  it('spreads replicas and leaders round-robin over the brokers', async () => {
    await settle(ctx.cluster.createTopic('t', { partitions: 3 }))
    expect(ctx.cluster.describe('t').map((p) => [p.leader, p.replicas, p.isr])).toEqual([
      [1, [1, 2, 3], [1, 2, 3]],
      [2, [2, 3, 1], [2, 3, 1]],
      [3, [3, 1, 2], [3, 1, 2]],
    ])
    for (const broker of ctx.cluster.brokers) {
      expect([...broker.partitions.values()].filter((p) => p.tp.topic === 't' && p.isLeader).map((p) => p.tp.partition)).toEqual([broker.id - 1])
    }
  })

  it('refuses a replication factor larger than the live brokers, and duplicate topics', async () => {
    await expect(ctx.cluster.createTopic('t', { replicationFactor: 4 })).rejects.toMatchObject({ code: 'INVALID_REPLICATION_FACTOR' })
    await settle(ctx.cluster.createTopic('t'))
    await expect(ctx.cluster.createTopic('t')).rejects.toMatchObject({ code: 'TOPIC_ALREADY_EXISTS' })
  })

  it('only the leader takes writes; followers answer NOT_LEADER_OR_FOLLOWER', async () => {
    await settle(ctx.cluster.createTopic('t'))
    await expect(settle(produce(2, 'x'))).rejects.toMatchObject({ code: 'NOT_LEADER_OR_FOLLOWER' })
  })
})

describe('the high watermark', () => {
  it('acks=all answers once every ISR member has the batch, and followers copy it exactly', async () => {
    await settle(ctx.cluster.createTopic('t'))
    const result = await settle(produce(1, 'a'))
    expect(result).toMatchObject({ baseOffset: 0 })
    const view = state(ctx.cluster)
    expect(view.replicaStates.map((r) => r.logEndOffset)).toEqual([1, 1, 1])
    expect(view.replicaStates[0]!.highWatermark).toBe(1)
    const [leaderLog, followerLog] = [ctx.cluster.broker(1).logs.get('t-0')!, ctx.cluster.broker(2).logs.get('t-0')!]
    expect([...followerLog.batches()]).toEqual([...leaderLog.batches()])
  })

  it('consumers never see what is not committed; a follower cut off holds the HW back until it leaves the ISR', async () => {
    await settle(ctx.cluster.createTopic('t'))
    await settle(produce(1, 'a'))
    ctx.cluster.isolate(3)
    const write = produce(1, 'b', -1, 0, 10_000)
    await advance(100)
    expect(ctx.cluster.broker(1).logs.get('t-0')!.logEndOffset).toBe(2)
    expect(state(ctx.cluster).replicaStates[0]!.highWatermark).toBe(1)
    expect(await committedValues()).toEqual(['a'])
    // replica.lag.time.max.ms later, broker 3 is dropped from the ISR and the write commits.
    await settle(write)
    expect(state(ctx.cluster).isr).toEqual([1, 2])
    expect(await committedValues()).toEqual(['a', 'b'])
  })

  it('acks=1 answers at once, before the followers have the batch', async () => {
    await settle(ctx.cluster.createTopic('t'))
    ctx.cluster.isolate(2)
    ctx.cluster.isolate(3)
    const result = await produce(1, 'a', 1)
    expect(result).toMatchObject({ baseOffset: 0 })
    expect(state(ctx.cluster).replicaStates[0]!.highWatermark).toBe(0)
  })

  it('refuses acks=all writes when the ISR is smaller than min.insync.replicas', async () => {
    await settle(ctx.cluster.createTopic('t', { config: { minInsyncReplicas: 2 } }))
    await settle(ctx.cluster.stopBroker(2))
    await settle(ctx.cluster.stopBroker(3))
    await until(() => state(ctx.cluster).isr.length === 1)
    await expect(settle(produce(1, 'a'))).rejects.toMatchObject({ code: 'NOT_ENOUGH_REPLICAS' })
    expect(await settle(produce(1, 'a', 1))).toMatchObject({ baseOffset: 0 }) // acks=1 still works
  })

  it('a follower that catches up is added back to the ISR', async () => {
    await settle(ctx.cluster.createTopic('t'))
    await settle(ctx.cluster.stopBroker(3))
    await until(() => !state(ctx.cluster).isr.includes(3))
    for (const value of ['a', 'b', 'c']) await settle(produce(1, value))
    await settle(ctx.cluster.startBroker(3))
    await until(() => state(ctx.cluster).isr.includes(3))
    expect(ctx.cluster.broker(3).logs.get('t-0')!.logEndOffset).toBe(3)
  })
})

describe('failover', () => {
  it('elects an in-sync replica with a new epoch when the leader dies; nothing committed is lost', async () => {
    await settle(ctx.cluster.createTopic('t'))
    for (const value of ['a', 'b']) await settle(produce(1, value))
    await settle(ctx.cluster.stopBroker(1))
    // Fenced after broker.session.timeout.ms without heartbeats; the next ISR member leads.
    await until(() => leaderOf(ctx.cluster, 't') === 2)
    expect(state(ctx.cluster)).toMatchObject({ leaderEpoch: 1, isr: [2, 3] })
    await settle(produce(2, 'c'))
    expect(await committedValues()).toEqual(['a', 'b', 'c'])
    // A request carrying the old epoch is refused.
    await expect(
      ctx.cluster.network.send('client', 2, (b) => b.offsetsForLeaderEpoch({ topic: 't', partition: 0 }, 0, 0)),
    ).rejects.toMatchObject({ code: 'FENCED_LEADER_EPOCH' })
  })

  it('a controlled shutdown moves leadership at once, without waiting for the session timeout', async () => {
    await settle(ctx.cluster.createTopic('t'))
    await settle(ctx.cluster.stopBroker(1, { graceful: true }))
    expect(leaderOf(ctx.cluster, 't')).toBe(2)
  })

  it('the old leader truncates the records it alone had (KIP-101) and copies the new leader', async () => {
    await settle(ctx.cluster.createTopic('t'))
    await settle(produce(1, 'a'))
    // Broker 1 is cut off but does not know it: it still takes acks=1 writes that no follower will ever copy.
    ctx.cluster.isolate(1)
    const lost = ctx.cluster.broker(1)
    await lost.produce({ topic: 't', partition: 0 }, batch('lost-1'), 1, 1000)
    await lost.produce({ topic: 't', partition: 0 }, batch('lost-2'), 1, 1000)
    expect(lost.logs.get('t-0')!.logEndOffset).toBe(3)
    await until(() => leaderOf(ctx.cluster, 't') === 2)
    await settle(produce(2, 'b'))
    await settle(produce(2, 'c'))
    ctx.cluster.heal(1)
    await until(() => state(ctx.cluster).isr.includes(1))
    const values = [...lost.logs.get('t-0')!.batches()].flatMap((b) => b.records.map((r) => r.value))
    expect(values).toEqual(['a', 'b', 'c'])
    expect(lost.logs.get('t-0')!.epochs).toEqual([
      { epoch: 0, startOffset: 0 },
      { epoch: 1, startOffset: 1 },
    ])
  })

  it('with no in-sync replica alive the partition goes offline, and comes back with its last ISR member', async () => {
    await settle(ctx.cluster.createTopic('t'))
    await settle(produce(1, 'a'))
    await settle(ctx.cluster.stopBroker(2))
    await settle(ctx.cluster.stopBroker(3))
    await until(() => state(ctx.cluster).isr.length === 1)
    await settle(ctx.cluster.stopBroker(1))
    await until(() => leaderOf(ctx.cluster, 't') === -1)
    expect(state(ctx.cluster).isr).toEqual([1]) // the ISR keeps the one replica known to have everything
    // Brokers 2 and 3 come back, but they are not in the ISR: they may not lead.
    await settle(ctx.cluster.startBroker(2))
    await settle(ctx.cluster.startBroker(3))
    await advance(2000)
    expect(leaderOf(ctx.cluster, 't')).toBe(-1)
    await settle(ctx.cluster.startBroker(1))
    await until(() => leaderOf(ctx.cluster, 't') === 1)
    expect(await committedValues()).toEqual(['a'])
  })

  it('unclean leader election trades data for availability', async () => {
    await settle(ctx.cluster.createTopic('t', { config: { uncleanLeaderElection: true } }))
    await settle(produce(1, 'a'))
    await settle(ctx.cluster.stopBroker(2))
    await until(() => !state(ctx.cluster).isr.includes(2))
    await settle(produce(1, 'b')) // broker 2 does not have it
    await settle(ctx.cluster.stopBroker(1))
    await settle(ctx.cluster.stopBroker(3))
    await until(() => leaderOf(ctx.cluster, 't') === -1)
    await settle(ctx.cluster.startBroker(2))
    await until(() => leaderOf(ctx.cluster, 't') === 2)
    expect(await committedValues()).toEqual(['a']) // 'b' was committed, and is gone
  })
})

describe('the metadata log', () => {
  it('is how every broker learns the cluster state, and a restarted broker replays it', async () => {
    await settle(ctx.cluster.createTopic('t', { partitions: 2 }))
    const types = ctx.cluster.controller.log.map((r) => r.type)
    expect(types.slice(0, 3)).toEqual(['RegisterBroker', 'RegisterBroker', 'RegisterBroker'])
    expect(types).toContain('Topic')
    const broker: Broker = ctx.cluster.broker(2)
    expect(broker.metadataOffset).toBe(ctx.cluster.controller.log.length)
    await settle(broker.stop())
    await settle(broker.start())
    await until(() => broker.metadataOffset === ctx.cluster.controller.log.length)
    expect(broker.image.partition({ topic: 't', partition: 1 })).toEqual(ctx.cluster.controller.image.partition({ topic: 't', partition: 1 }))
  })

  it('a restarted broker gets a new epoch, so the controller can tell incarnations apart', async () => {
    const broker = ctx.cluster.broker(3)
    const before = broker.brokerEpoch
    await settle(broker.stop())
    await settle(broker.start())
    expect(broker.brokerEpoch).toBeGreaterThan(before)
    expect(() => ctx.cluster.controller.heartbeat(3, before, 1e9)).toThrow(expect.objectContaining({ code: 'STALE_BROKER_EPOCH' }))
  })
})

describe('retention on a running cluster', () => {
  it('a follower behind the leader log start starts over there', async () => {
    const cluster = ctx.cluster
    await settle(cluster.createTopic('t', { config: { segmentBytes: 150, retentionMs: 1000 } }))
    await settle(cluster.stopBroker(3))
    await until(() => !state(cluster).isr.includes(3))
    for (let i = 0; i < 8; i++) await settle(produce(1, `v${i}`))
    await advance(5000)
    for (const id of [1, 2]) cluster.broker(id).logs.get('t-0')!.deleteOldSegments(8)
    const start = cluster.broker(1).logs.get('t-0')!.logStartOffset
    expect(start).toBeGreaterThan(0)
    await settle(cluster.startBroker(3))
    await until(() => state(cluster).isr.includes(3))
    expect(cluster.broker(3).logs.get('t-0')!.logStartOffset).toBe(start)
  })
})
