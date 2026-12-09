import { describe, expect, it } from 'vitest'
import {
  Consumer,
  OFFSETS_TOPIC,
  Producer,
  RangeAssignor,
  RoundRobinAssignor,
  tpKey,
  type ConsumerConfig,
  type ConsumerRecord,
  type TopicPartition,
} from '../src/index.ts'
import { coordinatorPartition } from '../src/protocol.ts'
import { advance, leaderOf, settle, until, useCluster, useFakeTime } from './helpers.ts'

useFakeTime()
const ctx = useCluster()

function consumer(config: Partial<ConsumerConfig> = {}) {
  return ctx.track(
    new Consumer(ctx.cluster, {
      autoOffsetReset: 'earliest',
      heartbeatIntervalMs: 100,
      sessionTimeoutMs: 1000,
      rebalanceTimeoutMs: 2000,
      ...config,
    }),
  )
}

async function produce(topic: string, records: Array<{ key?: string; value: string; partition?: number }>) {
  const producer = ctx.track(new Producer(ctx.cluster))
  await settle(Promise.all(records.map((r) => producer.send({ topic, ...r }))))
}

const all = (topic: string, partitions: number): TopicPartition[] => Array.from({ length: partitions }, (_, partition) => ({ topic, partition }))
const values = (records: ConsumerRecord[]) => records.map((r) => r.value)
const owned = (c: Consumer) => c.assignment().map(tpKey).sort()

/** Polls every consumer together, as separate processes would, until `done`. */
async function pollTogether(consumers: Consumer[], done: () => boolean, rounds = 50): Promise<ConsumerRecord[]> {
  const seen: ConsumerRecord[] = []
  for (let i = 0; i < rounds && !done(); i++) {
    for (const batch of await settle(Promise.all(consumers.map((c) => c.poll(100))))) seen.push(...batch)
  }
  if (!done()) throw new Error('pollTogether: condition never met')
  return seen
}

describe('reading', () => {
  it('reads from the earliest or the latest offset when there is nothing committed', async () => {
    await settle(ctx.cluster.createTopic('t'))
    await produce('t', [{ value: 'a' }, { value: 'b' }])
    const early = consumer()
    early.assign(all('t', 1))
    expect(values(await settle(early.poll(500)))).toEqual(['a', 'b'])
    const late = consumer({ autoOffsetReset: 'latest' })
    late.assign(all('t', 1))
    expect(await settle(late.poll(200))).toEqual([])
    expect(late.position({ topic: 't', partition: 0 })).toBe(2)
  })

  it('long-polls: an empty poll returns as soon as a record arrives, not at its timeout', async () => {
    await settle(ctx.cluster.createTopic('t'))
    const c = consumer()
    c.assign(all('t', 1))
    const start = Date.now()
    const poll = c.poll(30_000)
    await advance(300)
    await produce('t', [{ value: 'late' }])
    expect(values(await settle(poll))).toEqual(['late'])
    expect(Date.now() - start).toBeLessThan(2000)
  })

  it('returns at most max.poll.records, keeping the rest buffered for the next poll', async () => {
    await settle(ctx.cluster.createTopic('t'))
    await produce('t', Array.from({ length: 7 }, (_, i) => ({ key: 'k', value: `${i}` })))
    const c = consumer({ maxPollRecords: 3 })
    c.assign(all('t', 1))
    expect(values(await settle(c.poll(500)))).toEqual(['0', '1', '2'])
    expect(values(await settle(c.poll(500)))).toEqual(['3', '4', '5'])
    expect(values(await settle(c.poll(500)))).toEqual(['6'])
  })

  it('replays by seeking: the broker does not track what was read', async () => {
    await settle(ctx.cluster.createTopic('t'))
    await produce('t', [{ key: 'k', value: 'a' }, { key: 'k', value: 'b' }, { key: 'k', value: 'c' }])
    const c = consumer()
    c.assign(all('t', 1))
    expect(values(await settle(c.poll(500)))).toEqual(['a', 'b', 'c'])
    c.seek({ topic: 't', partition: 0 }, 1)
    expect(values(await settle(c.poll(500)))).toEqual(['b', 'c'])
  })

  it('keeps reading through a leader failover', async () => {
    await settle(ctx.cluster.createTopic('t'))
    await produce('t', [{ key: 'k', value: 'a' }])
    const c = consumer()
    c.assign(all('t', 1))
    expect(values(await settle(c.poll(500)))).toEqual(['a'])
    await settle(ctx.cluster.stopBroker(leaderOf(ctx.cluster, 't')))
    await until(() => ctx.cluster.describe('t')[0]!.leaderEpoch === 1)
    await produce('t', [{ key: 'k', value: 'b' }])
    const seen: ConsumerRecord[] = []
    async function pollUntilSeen() {
      while (seen.length === 0) seen.push(...(await c.poll(100)))
    }
    await settle(pollUntilSeen())
    expect(values(seen)).toEqual(['b'])
  })
})

describe('consumer groups', () => {
  it('splits the partitions among the members, each to exactly one', async () => {
    await settle(ctx.cluster.createTopic('t', { partitions: 4 }))
    const [a, b] = [consumer({ groupId: 'g', clientId: 'a' }), consumer({ groupId: 'g', clientId: 'b' })]
    a.subscribe(['t'])
    b.subscribe(['t'])
    await pollTogether([a, b], () => a.assignment().length + b.assignment().length === 4)
    expect([...owned(a), ...owned(b)].sort()).toEqual(['t-0', 't-1', 't-2', 't-3'])
    expect(a.assignment()).toHaveLength(2)
    const coordinator = await settle(ctx.cluster.network.send('client', 1, (broker) => broker.findCoordinator('group', 'g')))
    const group = ctx.cluster.broker(coordinator).groups.describeGroup('g')
    expect(group).toMatchObject({ state: 'Stable', protocol: 'range', generationId: 1 })
    expect(group.members).toHaveLength(2)
  })

  it('rebalances when a member joins, and again when one leaves', async () => {
    await settle(ctx.cluster.createTopic('t', { partitions: 3 }))
    const a = consumer({ groupId: 'g', clientId: 'a' })
    a.subscribe(['t'])
    await pollTogether([a], () => a.assignment().length === 3)
    const b = consumer({ groupId: 'g', clientId: 'b' })
    b.subscribe(['t'])
    await pollTogether([a, b], () => a.assignment().length > 0 && b.assignment().length > 0 && a.assignment().length + b.assignment().length === 3)
    await settle(b.close())
    await pollTogether([a], () => a.assignment().length === 3)
  })

  it('a member that stops heartbeating is removed after session.timeout.ms', async () => {
    await settle(ctx.cluster.createTopic('t', { partitions: 2 }))
    const a = consumer({ groupId: 'g', clientId: 'a' })
    // Heartbeats every 60s against a 1s session: as good as dead once it joined.
    const dead = consumer({ groupId: 'g', clientId: 'dead', heartbeatIntervalMs: 60_000 })
    a.subscribe(['t'])
    dead.subscribe(['t'])
    await pollTogether([a, dead], () => a.assignment().length === 1 && dead.assignment().length === 1)
    await pollTogether([a], () => a.assignment().length === 2)
  })

  it('calls the rebalance listener: revoked before rejoining, assigned after', async () => {
    await settle(ctx.cluster.createTopic('t', { partitions: 2 }))
    const events: string[] = []
    const a = consumer({ groupId: 'g', clientId: 'a' })
    a.subscribe(['t'], {
      onPartitionsRevoked: (tps) => void events.push(`revoked ${tps.map(tpKey)}`),
      onPartitionsAssigned: (tps) => void events.push(`assigned ${tps.map(tpKey)}`),
    })
    await pollTogether([a], () => a.assignment().length === 2)
    const b = consumer({ groupId: 'g', clientId: 'b' })
    b.subscribe(['t'])
    await pollTogether([a, b], () => b.assignment().length === 1)
    expect(events).toEqual(['assigned t-0,t-1', 'revoked t-0,t-1', `assigned ${a.assignment().map(tpKey)}`])
  })

  it('resumes from the committed offsets, after a restart of the whole group', async () => {
    await settle(ctx.cluster.createTopic('t'))
    await produce('t', [{ key: 'k', value: 'a' }, { key: 'k', value: 'b' }])
    const first = consumer({ groupId: 'g', enableAutoCommit: false })
    first.subscribe(['t'])
    const seen = await pollTogether([first], () => first.position({ topic: 't', partition: 0 }) === 2)
    expect(values(seen)).toEqual(['a', 'b'])
    await settle(first.commitSync())
    await settle(first.close())
    await produce('t', [{ key: 'k', value: 'c' }])
    const second = consumer({ groupId: 'g' })
    second.subscribe(['t'])
    expect(values(await pollTogether([second], () => second.position({ topic: 't', partition: 0 }) === 3))).toEqual(['c'])
  })

  it('refuses a commit from a generation that is over', async () => {
    await settle(ctx.cluster.createTopic('t', { partitions: 2 }))
    const a = consumer({ groupId: 'g', clientId: 'a', enableAutoCommit: false })
    a.subscribe(['t'])
    await pollTogether([a], () => a.assignment().length === 2)
    const stale = a.groupMetadata()
    const b = consumer({ groupId: 'g', clientId: 'b' })
    b.subscribe(['t'])
    await pollTogether([a, b], () => b.assignment().length === 1)
    const coordinator = await settle(ctx.cluster.network.send('client', 1, (broker) => broker.findCoordinator('group', 'g')))
    await expect(
      settle(ctx.cluster.network.send('client', coordinator, (broker) =>
        broker.groups.commitOffsets('g', stale.generationId, stale.memberId, [{ topic: 't', partition: 0, offset: 99 }]),
      )),
    ).rejects.toMatchObject({ code: 'ILLEGAL_GENERATION' })
  })

  it('auto-commits the positions every auto.commit.interval.ms', async () => {
    await settle(ctx.cluster.createTopic('t'))
    await produce('t', [{ key: 'k', value: 'a' }])
    const c = consumer({ groupId: 'g', autoCommitIntervalMs: 500 })
    c.subscribe(['t'])
    await pollTogether([c], () => c.position({ topic: 't', partition: 0 }) === 1)
    await advance(600)
    await settle(c.poll(10))
    await advance(100)
    expect(await settle(c.committed(all('t', 1)))).toEqual(new Map([['t-0', 1]]))
  })

  it('survives the loss of its coordinator: the offsets are in a replicated log', async () => {
    await settle(ctx.cluster.createTopic('t'))
    await produce('t', [{ key: 'k', value: 'a' }])
    const c = consumer({ groupId: 'g', enableAutoCommit: false })
    c.subscribe(['t'])
    await pollTogether([c], () => c.position({ topic: 't', partition: 0 }) === 1)
    await settle(c.commitSync())
    await settle(c.close())
    const offsetsPartition = coordinatorPartition('g', ctx.cluster.describe(OFFSETS_TOPIC).length)
    const coordinator = leaderOf(ctx.cluster, OFFSETS_TOPIC, offsetsPartition)
    await settle(ctx.cluster.stopBroker(coordinator))
    await until(() => ![coordinator, -1].includes(leaderOf(ctx.cluster, OFFSETS_TOPIC, offsetsPartition)))
    const again = consumer({ groupId: 'g' })
    expect(await settle(again.committed(all('t', 1)))).toEqual(new Map([['t-0', 1]]))
  })
})

describe('assignors', () => {
  const members = [
    { memberId: 'b', subscription: ['x', 'y'] },
    { memberId: 'a', subscription: ['x', 'y'] },
  ]
  const show = (assignment: Map<string, TopicPartition[]>) =>
    Object.fromEntries([...assignment].map(([m, tps]) => [m, tps.map(tpKey)]))

  it('range: contiguous ranges per topic, extra partitions to the first members', () => {
    expect(show(RangeAssignor.assign(new Map([['x', 3], ['y', 3]]), members))).toEqual({
      a: ['x-0', 'x-1', 'y-0', 'y-1'],
      b: ['x-2', 'y-2'],
    })
  })

  it('round robin: partitions dealt in turn across topics, more even', () => {
    expect(show(RoundRobinAssignor.assign(new Map([['x', 3], ['y', 3]]), members))).toEqual({
      a: ['x-0', 'x-2', 'y-1'],
      b: ['x-1', 'y-0', 'y-2'],
    })
  })

  it('only gives a member the topics it subscribes to', () => {
    const mixed = [
      { memberId: 'a', subscription: ['x'] },
      { memberId: 'b', subscription: ['y'] },
    ]
    expect(show(RoundRobinAssignor.assign(new Map([['x', 2], ['y', 1]]), mixed))).toEqual({ a: ['x-0', 'x-1'], b: ['y-0'] })
  })

  it('a group runs the first assignor every member supports', async () => {
    await settle(ctx.cluster.createTopic('t', { partitions: 2 }))
    const a = consumer({ groupId: 'g', clientId: 'a', assignors: [RoundRobinAssignor, RangeAssignor] })
    const b = consumer({ groupId: 'g', clientId: 'b', assignors: [RangeAssignor] })
    a.subscribe(['t'])
    b.subscribe(['t'])
    await pollTogether([a, b], () => a.assignment().length === 1 && b.assignment().length === 1)
    const coordinator = await settle(ctx.cluster.network.send('client', 1, (broker) => broker.findCoordinator('group', 'g')))
    expect(ctx.cluster.broker(coordinator).groups.describeGroup('g').protocol).toBe('range')
  })
})
