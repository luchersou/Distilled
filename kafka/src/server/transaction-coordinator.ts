/**
 * The transaction coordinator: atomic writes across partitions.
 *
 * A transaction lets a producer write to several partitions, and commit
 * consumer offsets, so that all of it becomes visible or none of it does.
 * Records are written to the partitions as they are sent, flagged as
 * transactional. Nothing is copied at commit time. The coordinator only
 * has to remember which partitions were touched and then, at the end, write
 * a COMMIT or ABORT *marker* to each of them. A read_committed consumer
 * stops at the first open transaction (the last stable offset) and drops
 * the records whose marker says ABORT.
 *
 *   Empty ──AddPartitions──► Ongoing ──EndTxn──► PrepareCommit ──markers──► CompleteCommit
 *                                          └───► PrepareAbort  ──markers──► CompleteAbort
 *
 * Writing PrepareCommit to `__transaction_state` is the commit point. From
 * then on the transaction *will* commit: if the coordinator dies while
 * writing markers, its successor reads the log, finds PrepareCommit, and
 * writes the markers itself.
 *
 * Zombies are fenced with the epoch. Calling `initTransactions()` again with
 * the same transactional id (a restarted instance of the same app) bumps the
 * epoch and aborts whatever the old instance left open. From then on every
 * write of the old instance is refused with PRODUCER_FENCED, by the
 * coordinator and by every partition.
 */
import {
  KafkaError,
  coordinatorPartition,
  hasCode,
  sleep,
  tpKey,
  type ControlType,
  type TopicPartition,
} from '../protocol.ts'
import { OFFSETS_TOPIC, TRANSACTION_TOPIC, type Broker } from './broker.ts'
import type { Partition } from './partition.ts'

export type TransactionState = 'Empty' | 'Ongoing' | 'PrepareCommit' | 'PrepareAbort' | 'CompleteCommit' | 'CompleteAbort'

export interface TransactionMetadata {
  readonly transactionalId: string
  readonly producerId: number
  readonly producerEpoch: number
  readonly timeoutMs: number
  readonly state: TransactionState
  /** Every partition that may hold records of the open transaction: each gets a marker. */
  readonly partitions: readonly TopicPartition[]
  readonly startTime: number
}

export class TransactionCoordinator {
  readonly #broker: Broker
  readonly #transactions = new Map<string, TransactionMetadata>()
  readonly #loaded = new Map<number, number>()

  constructor(broker: Broker) {
    this.#broker = broker
  }

  // ── Following leadership of __transaction_state ─────────────────────

  /** Rebuilds the transactions of a partition, and finishes the ones caught between prepare and complete. */
  onElection(partition: Partition): void {
    const index = partition.tp.partition
    if (this.#loaded.get(index) === partition.state.leaderEpoch) return
    this.onResignation(index)
    for (const batch of partition.log.batches()) {
      for (const record of batch.records) {
        if (record.value === null) this.#transactions.delete(record.key!)
        else this.#transactions.set(record.key!, JSON.parse(record.value) as TransactionMetadata)
      }
    }
    this.#loaded.set(index, partition.state.leaderEpoch)
    for (const txn of this.#transactions.values()) {
      if (this.#partitionOf(txn.transactionalId) !== index) continue
      if (txn.state === 'PrepareCommit' || txn.state === 'PrepareAbort') void this.#sendMarkers(txn)
    }
  }

  onResignation(index: number): void {
    this.#loaded.delete(index)
    for (const id of [...this.#transactions.keys()]) {
      if (this.#partitionOf(id) === index) this.#transactions.delete(id)
    }
  }

  shutdown(): void {
    for (const index of [...this.#loaded.keys()]) this.onResignation(index)
  }

  #partitionOf(transactionalId: string): number {
    const topic = this.#broker.image.topics.get(TRANSACTION_TOPIC)
    if (!topic) throw new KafkaError('COORDINATOR_NOT_AVAILABLE')
    return coordinatorPartition(transactionalId, topic.partitions.length)
  }

  #assertCoordinator(transactionalId: string): number {
    const index = this.#partitionOf(transactionalId)
    if (!this.#loaded.has(index)) throw new KafkaError('NOT_COORDINATOR', `Broker ${this.#broker.id} is not the coordinator of ${transactionalId}`)
    return index
  }

  /** The log decides: the new state is written and replicated first, and only then becomes the state in memory. */
  async #persist(next: TransactionMetadata): Promise<TransactionMetadata> {
    const index = this.#assertCoordinator(next.transactionalId)
    const partition = this.#broker.leaderPartition({ topic: TRANSACTION_TOPIC, partition: index })
    try {
      await partition.appendAsLeader(
        {
          producerId: -1,
          producerEpoch: -1,
          baseSequence: -1,
          isTransactional: false,
          isControl: false,
          records: [{ key: next.transactionalId, value: JSON.stringify(next), timestamp: Date.now() }],
        },
        -1,
        this.#broker.config.requestTimeoutMs,
      )
    } catch (error) {
      if (hasCode(error, 'NOT_LEADER_OR_FOLLOWER')) throw new KafkaError('NOT_COORDINATOR')
      if (hasCode(error, 'NOT_ENOUGH_REPLICAS', 'REQUEST_TIMED_OUT')) throw new KafkaError('COORDINATOR_NOT_AVAILABLE')
      throw error
    }
    this.#transactions.set(next.transactionalId, next)
    return next
  }

  #current(transactionalId: string, producerId: number, producerEpoch: number): TransactionMetadata {
    this.#assertCoordinator(transactionalId)
    const txn = this.#transactions.get(transactionalId)
    if (!txn || txn.producerId !== producerId) throw new KafkaError('INVALID_TXN_STATE', `No producer ${producerId} for ${transactionalId}`)
    if (producerEpoch !== txn.producerEpoch) {
      throw new KafkaError('PRODUCER_FENCED', `Epoch ${producerEpoch} of ${transactionalId} was fenced by epoch ${txn.producerEpoch}`)
    }
    return txn
  }

  // ── Requests ─────────────────────────────────────────────────────────

  /**
   * InitProducerId with a transactional id: the same producer id as before,
   * with the next epoch. A transaction left open by the previous epoch is
   * aborted first; the caller retries until that is done.
   */
  async initProducerId(transactionalId: string, timeoutMs: number): Promise<{ producerId: number; producerEpoch: number }> {
    this.#assertCoordinator(transactionalId)
    const txn = this.#transactions.get(transactionalId)
    if (!txn) {
      const producerId = await this.#broker.network.toController(this.#broker.id, (c) => c.allocateProducerId())
      const created = await this.#persist({ transactionalId, producerId, producerEpoch: 0, timeoutMs, state: 'Empty', partitions: [], startTime: Date.now() })
      return { producerId: created.producerId, producerEpoch: created.producerEpoch }
    }
    if (txn.state === 'PrepareCommit' || txn.state === 'PrepareAbort') throw new KafkaError('CONCURRENT_TRANSACTIONS')
    if (txn.state === 'Ongoing') {
      await this.#endTransaction(txn, 'ABORT', true)
      throw new KafkaError('CONCURRENT_TRANSACTIONS', `Aborting the open transaction of ${transactionalId} first`)
    }
    const next = await this.#persist({ ...txn, producerEpoch: txn.producerEpoch + 1, timeoutMs, state: 'Empty', partitions: [] })
    return { producerId: next.producerId, producerEpoch: next.producerEpoch }
  }

  /** AddPartitionsToTxn: called before the first write to each partition, so the coordinator knows where markers go. */
  async addPartitions(transactionalId: string, producerId: number, producerEpoch: number, partitions: readonly TopicPartition[]): Promise<void> {
    const txn = this.#current(transactionalId, producerId, producerEpoch)
    if (txn.state === 'PrepareCommit' || txn.state === 'PrepareAbort') throw new KafkaError('CONCURRENT_TRANSACTIONS')
    const ongoing = txn.state === 'Ongoing'
    const known = new Set((ongoing ? txn.partitions : []).map(tpKey))
    const added = partitions.filter((tp) => !known.has(tpKey(tp)))
    if (ongoing && added.length === 0) return
    await this.#persist({
      ...txn,
      state: 'Ongoing',
      partitions: [...(ongoing ? txn.partitions : []), ...added],
      startTime: ongoing ? txn.startTime : Date.now(),
    })
  }

  /** AddOffsetsToTxn: the group's partition of `__consumer_offsets` joins the transaction. */
  async addOffsets(transactionalId: string, producerId: number, producerEpoch: number, groupId: string): Promise<void> {
    const offsets = this.#broker.image.topics.get(OFFSETS_TOPIC)!
    const partition = coordinatorPartition(groupId, offsets.partitions.length)
    await this.addPartitions(transactionalId, producerId, producerEpoch, [{ topic: OFFSETS_TOPIC, partition }])
  }

  /** EndTxn. Returns once the decision is in the log; the markers are written after. */
  async endTxn(transactionalId: string, producerId: number, producerEpoch: number, commit: boolean): Promise<void> {
    const txn = this.#current(transactionalId, producerId, producerEpoch)
    const type: ControlType = commit ? 'COMMIT' : 'ABORT'
    switch (txn.state) {
      case 'Ongoing':
        await this.#endTransaction(txn, type, false)
        return
      case 'Empty':
        return // nothing was written: nothing to commit or abort
      case 'PrepareCommit':
      case 'CompleteCommit':
        if (commit) return // a retry of a commit that already went through
        break
      case 'PrepareAbort':
      case 'CompleteAbort':
        if (!commit) return
        break
    }
    throw new KafkaError('INVALID_TXN_STATE', `Cannot ${type} ${transactionalId} in state ${txn.state}`)
  }

  /** Aborts transactions open longer than their timeout. The epoch goes up, so their producer is fenced. */
  abortTimedOut(): void {
    const now = Date.now()
    for (const txn of this.#transactions.values()) {
      if (txn.state === 'Ongoing' && now - txn.startTime > txn.timeoutMs && this.#loaded.has(this.#partitionOf(txn.transactionalId))) {
        this.#endTransaction(txn, 'ABORT', true).catch(() => {})
      }
    }
  }

  async #endTransaction(txn: TransactionMetadata, type: ControlType, bumpEpoch: boolean): Promise<void> {
    const prepared = await this.#persist({
      ...txn,
      state: type === 'COMMIT' ? 'PrepareCommit' : 'PrepareAbort',
      producerEpoch: bumpEpoch ? txn.producerEpoch + 1 : txn.producerEpoch,
    })
    void this.#sendMarkers(prepared)
  }

  /** Writes the marker to every partition of the transaction, retrying each until it lands, then records completion. */
  async #sendMarkers(txn: TransactionMetadata): Promise<void> {
    const type: ControlType = txn.state === 'PrepareCommit' ? 'COMMIT' : 'ABORT'
    const index = this.#partitionOf(txn.transactionalId)
    const epoch = this.#loaded.get(index)
    const stillOurs = () => this.#loaded.get(index) === epoch && this.#broker.running
    await Promise.all(
      txn.partitions.map(async (tp) => {
        while (stillOurs()) {
          try {
            const leader = this.#broker.image.partition(tp)?.leader ?? -1
            if (leader < 0) throw new KafkaError('LEADER_NOT_AVAILABLE')
            await this.#broker.network.send(this.#broker.id, leader, (b) => b.writeTxnMarker(tp, txn.producerId, txn.producerEpoch, type))
            return
          } catch {
            await sleep(this.#broker.config.replicaFetchBackoffMs)
          }
        }
      }),
    )
    const complete: TransactionMetadata = { ...txn, state: type === 'COMMIT' ? 'CompleteCommit' : 'CompleteAbort', partitions: [] }
    while (stillOurs() && this.#transactions.get(txn.transactionalId) === txn) {
      try {
        await this.#persist(complete)
        return
      } catch {
        await sleep(this.#broker.config.replicaFetchBackoffMs)
      }
    }
  }

  describe(transactionalId: string): TransactionMetadata | undefined {
    this.#assertCoordinator(transactionalId)
    return this.#transactions.get(transactionalId)
  }
}
