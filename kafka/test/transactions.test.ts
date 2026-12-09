import { describe, expect, it } from 'vitest'
import { Consumer, OFFSETS_TOPIC, Producer, TRANSACTION_TOPIC, type ConsumerRecord, type IsolationLevel, type ProducerConfig } from '../src/index.ts'
import { coordinatorPartition } from '../src/protocol.ts'
import { advance, leaderOf, settle, until, useCluster, useFakeTime } from './helpers.ts'

useFakeTime()
const ctx = useCluster()

function txProducer(transactionalId = 'tx', config: Partial<ProducerConfig> = {}) {
  return ctx.track(new Producer(ctx.cluster, { transactionalId, ...config }))
}

/** Everything readable now from `t`, as a fresh consumer at this isolation level sees it. */
async function read(isolationLevel: IsolationLevel, partitions: number | number[] = 1, topic = 't'): Promise<string[]> {
  const c = ctx.track(new Consumer(ctx.cluster, { autoOffsetReset: 'earliest', isolationLevel, fetchMaxWaitMs: 50 }))
  const list = typeof partitions === 'number' ? Array.from({ length: partitions }, (_, i) => i) : partitions
  c.assign(list.map((partition) => ({ topic, partition })))
  const seen: ConsumerRecord[] = []
  for (let i = 0; i < 5; i++) seen.push(...(await settle(c.poll(100))))
  return seen.map((r) => r.value!).sort()
}

function coordinatorOf(transactionalId: string): number {
  const partition = coordinatorPartition(transactionalId, ctx.cluster.describe(TRANSACTION_TOPIC).length)
  return leaderOf(ctx.cluster, TRANSACTION_TOPIC, partition)
}

const stateOf = (transactionalId: string) => ctx.cluster.broker(coordinatorOf(transactionalId)).transactions.describe(transactionalId)

describe('commit and abort', () => {
  it('a committed transaction becomes visible on every partition at once', async () => {
    await settle(ctx.cluster.createTopic('t', { partitions: 3 }))
    const p = txProducer()
    await settle(p.initTransactions())
    p.beginTransaction()
    await settle(Promise.all(['a', 'b', 'c'].map((value, partition) => p.send({ topic: 't', partition, value }))))
    expect(await read('read_committed', 3)).toEqual([])
    expect(await read('read_uncommitted', 3)).toEqual(['a', 'b', 'c'])
    await settle(p.commitTransaction())
    await until(() => stateOf('tx')?.state === 'CompleteCommit')
    expect(await read('read_committed', 3)).toEqual(['a', 'b', 'c'])
  })

  it('an aborted transaction stays in the log, but read_committed consumers skip it', async () => {
    await settle(ctx.cluster.createTopic('t'))
    const p = txProducer()
    await settle(p.initTransactions())
    p.beginTransaction()
    await settle(p.send({ topic: 't', value: 'kept' }))
    await settle(p.commitTransaction())
    p.beginTransaction()
    await settle(p.send({ topic: 't', value: 'rolled-back' }))
    await settle(p.abortTransaction())
    p.beginTransaction()
    await settle(p.send({ topic: 't', value: 'kept-too' }))
    await settle(p.commitTransaction())
    await until(() => stateOf('tx')?.state === 'CompleteCommit')
    expect(await read('read_committed')).toEqual(['kept', 'kept-too'])
    expect(await read('read_uncommitted')).toEqual(['kept', 'kept-too', 'rolled-back'])
    // Three markers in the log: COMMIT, ABORT, COMMIT. Control records are never handed to the application.
    const log = ctx.cluster.broker(leaderOf(ctx.cluster, 't')).logs.get('t-0')!
    expect([...log.batches()].filter((b) => b.isControl).map((b) => b.records[0]!.key)).toEqual(['COMMIT', 'ABORT', 'COMMIT'])
  })

  it('read_committed stops at the first open transaction (the last stable offset), even for plain records after it', async () => {
    await settle(ctx.cluster.createTopic('t'))
    const p = txProducer()
    await settle(p.initTransactions())
    p.beginTransaction()
    await settle(p.send({ topic: 't', value: 'in-txn' }))
    const plain = ctx.track(new Producer(ctx.cluster))
    await settle(plain.send({ topic: 't', value: 'plain' }))
    expect(await read('read_committed')).toEqual([]) // 'plain' is committed, but after the open transaction
    expect(await read('read_uncommitted')).toEqual(['in-txn', 'plain'])
    await settle(p.commitTransaction())
    await until(() => stateOf('tx')?.state === 'CompleteCommit')
    expect(await read('read_committed')).toEqual(['in-txn', 'plain'])
  })

  it('follows the coordinator states: Empty → Ongoing → PrepareCommit → CompleteCommit', async () => {
    await settle(ctx.cluster.createTopic('t'))
    const p = txProducer()
    await settle(p.initTransactions())
    expect(stateOf('tx')).toMatchObject({ state: 'Empty', producerEpoch: 0 })
    p.beginTransaction()
    await settle(p.send({ topic: 't', value: 'v' }))
    expect(stateOf('tx')).toMatchObject({ state: 'Ongoing', partitions: [{ topic: 't', partition: 0 }] })
    await settle(p.commitTransaction())
    await until(() => stateOf('tx')?.state === 'CompleteCommit')
    expect(stateOf('tx')!.partitions).toEqual([])
    expect(p.transactionState).toBe('READY')
  })

  it('refuses calls out of order', async () => {
    const p = txProducer()
    expect(() => p.beginTransaction()).toThrow('in state UNINITIALIZED')
    await settle(p.initTransactions())
    await expect(p.send({ topic: 't', value: 'v' })).rejects.toThrow('in state READY')
    await expect(p.commitTransaction()).rejects.toThrow('in state READY')
  })
})

describe('fencing', () => {
  it('a second producer with the same transactional id fences the first (a zombie)', async () => {
    await settle(ctx.cluster.createTopic('t'))
    const zombie = txProducer('app')
    await settle(zombie.initTransactions())
    zombie.beginTransaction()
    await settle(zombie.send({ topic: 't', value: 'zombie-1' }))

    const successor = txProducer('app')
    await settle(successor.initTransactions()) // aborts the zombie's open transaction, bumps the epoch
    expect(successor.producerEpoch).toBeGreaterThan(zombie.producerEpoch)

    await expect(settle(zombie.send({ topic: 't', value: 'zombie-2' }))).rejects.toMatchObject({ code: 'PRODUCER_FENCED' })
    await expect(settle(zombie.commitTransaction())).rejects.toMatchObject({ code: 'PRODUCER_FENCED' })
    expect(zombie.transactionState).toBe('FATAL_ERROR')

    successor.beginTransaction()
    await settle(successor.send({ topic: 't', value: 'successor' }))
    await settle(successor.commitTransaction())
    await until(() => stateOf('app')?.state === 'CompleteCommit')
    expect(await read('read_committed')).toEqual(['successor'])
  })

  it('aborts a transaction that outlives transaction.timeout.ms, and fences its producer', async () => {
    await settle(ctx.cluster.createTopic('t'))
    const p = txProducer('slow', { transactionTimeoutMs: 1000 })
    await settle(p.initTransactions())
    p.beginTransaction()
    await settle(p.send({ topic: 't', value: 'too-late' }))
    await advance(15_000) // the coordinator checks every 10s
    expect(stateOf('slow')).toMatchObject({ state: 'CompleteAbort', producerEpoch: 1 })
    await expect(settle(p.commitTransaction())).rejects.toMatchObject({ code: 'PRODUCER_FENCED' })
    expect(await read('read_committed')).toEqual([])
  })
})

describe('offsets in transactions (read-process-write)', () => {
  async function setupGroup() {
    await settle(ctx.cluster.createTopic('in'))
    await settle(ctx.cluster.createTopic('t'))
    const plain = ctx.track(new Producer(ctx.cluster))
    await settle(Promise.all(['1', '2', '3'].map((value) => plain.send({ topic: 'in', key: 'k', value }))))
    const c = ctx.track(
      new Consumer(ctx.cluster, { groupId: 'g', autoOffsetReset: 'earliest', enableAutoCommit: false, isolationLevel: 'read_committed', heartbeatIntervalMs: 100 }),
    )
    c.subscribe(['in'])
    const records: ConsumerRecord[] = []
    while (records.length < 3) records.push(...(await settle(c.poll(200))))
    return { c, records }
  }

  it('commits the consumed offsets together with the produced output', async () => {
    const { c, records } = await setupGroup()
    const p = txProducer()
    await settle(p.initTransactions())
    p.beginTransaction()
    for (const r of records) await settle(p.send({ topic: 't', value: `${r.value}!` }))
    await settle(p.sendOffsetsToTransaction(c.currentOffsets(), c.groupMetadata()))
    // The offset is in __consumer_offsets already, but pending: read_committed consumers must wait for it.
    await expect(settle(c.committed([{ topic: 'in', partition: 0 }]), 500)).rejects.toThrow()
    await settle(p.commitTransaction())
    await until(() => stateOf('tx')?.state === 'CompleteCommit')
    expect(await settle(c.committed([{ topic: 'in', partition: 0 }]))).toEqual(new Map([['in-0', 3]]))
    expect(await read('read_committed')).toEqual(['1!', '2!', '3!'])
    expect(stateOf('tx')!.state).toBe('CompleteCommit')
  })

  it('an abort rolls back the offsets too, so the input is processed again', async () => {
    const { c, records } = await setupGroup()
    const p = txProducer()
    await settle(p.initTransactions())
    p.beginTransaction()
    for (const r of records) await settle(p.send({ topic: 't', value: `${r.value}!` }))
    await settle(p.sendOffsetsToTransaction(c.currentOffsets(), c.groupMetadata()))
    await settle(p.abortTransaction())
    await until(() => stateOf('tx')?.state === 'CompleteAbort')
    expect(await settle(c.committed([{ topic: 'in', partition: 0 }]))).toEqual(new Map([['in-0', -1]]))
    expect(await read('read_committed')).toEqual([])
  })

  it('the offsets partition is part of the transaction, and gets its marker', async () => {
    const { c } = await setupGroup()
    const p = txProducer()
    await settle(p.initTransactions())
    p.beginTransaction()
    await settle(p.sendOffsetsToTransaction(c.currentOffsets(), c.groupMetadata()))
    const offsetsPartition = coordinatorPartition('g', ctx.cluster.describe(OFFSETS_TOPIC).length)
    expect(stateOf('tx')!.partitions).toEqual([{ topic: OFFSETS_TOPIC, partition: offsetsPartition }])
    await settle(p.commitTransaction())
    await until(() => stateOf('tx')?.state === 'CompleteCommit')
    const log = ctx.cluster.broker(leaderOf(ctx.cluster, OFFSETS_TOPIC, offsetsPartition)).logs.get(`${OFFSETS_TOPIC}-${offsetsPartition}`)!
    expect([...log.batches()].some((b) => b.isControl && b.records[0]!.key === 'COMMIT')).toBe(true)
  })
})

describe('coordinator failover', () => {
  it('a new coordinator finishes a commit the old one decided but could not complete', async () => {
    await settle(ctx.cluster.createTopic('t', { partitions: 3, replicationFactor: 1 }))
    const coordinator = coordinatorOf('tx')
    // A partition on another broker, which we then cut off: offline, its marker cannot be written yet.
    const target = ctx.cluster.describe('t').find((p) => p.leader !== coordinator)!
    const p = txProducer()
    await settle(p.initTransactions())
    p.beginTransaction()
    await settle(p.send({ topic: 't', partition: target.partition, value: 'decided' }))
    ctx.cluster.isolate(target.leader)
    await until(() => ctx.cluster.describe('t')[target.partition]!.leader === -1)
    await settle(p.commitTransaction()) // returns once PrepareCommit is replicated: the commit point
    expect(stateOf('tx')!.state).toBe('PrepareCommit')
    // The coordinator dies before the marker lands. Its successor reads PrepareCommit and finishes the job.
    await settle(ctx.cluster.stopBroker(coordinator))
    ctx.cluster.heal(target.leader)
    await until(() => ![coordinator, -1].includes(coordinatorOf('tx')))
    await until(() => stateOf('tx')?.state === 'CompleteCommit', 30_000)
    expect(await read('read_committed', [target.partition])).toEqual(['decided'])
  })
})
