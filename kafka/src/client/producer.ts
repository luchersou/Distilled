/**
 * The producer: send() into the accumulator, a sender that ships batches to
 * leaders, and (optionally) transactions on top.
 *
 * Delivery guarantees come from three settings working together:
 *
 * - `acks`: how many replicas must have a batch before it counts as sent.
 *   With `all`, a batch survives the loss of its leader.
 * - retries: every retriable error (leader moved, timeout, lost response)
 *   sends the same batch again, until `delivery.timeout.ms`.
 * - idempotence (on by default since Kafka 3.0): the producer id and a
 *   sequence number per partition make those retries safe. A retry of a
 *   batch the leader already wrote is recognised and not written twice.
 *
 * So acks=all + retries + idempotence is "exactly once per partition".
 * Transactions extend it across partitions and to consumer offsets.
 *
 * Ordering: this model keeps one batch in flight per partition, so a retry
 * can never be overtaken. Kafka allows up to five, and uses the sequence
 * numbers to keep them in order on the broker.
 */
import {
  KafkaError,
  NO_PRODUCER_ID,
  NO_SEQUENCE,
  hasCode,
  isRetriable,
  sleep,
  tpKey,
  type Header,
  type TopicPartition,
} from '../protocol.ts'
import type { Broker } from '../server/broker.ts'
import type { CommittedOffset } from '../server/group-coordinator.ts'
import type { Acks } from '../server/partition.ts'
import { RecordAccumulator, type ProducerBatch, type RecordMetadata } from './accumulator.ts'
import { ClientMetadata, type Connection } from './metadata.ts'
import { StickyPartitioner, partitionForKey } from './partitioner.ts'

export interface ProducerConfig {
  readonly clientId: string
  /** `all` (or -1): the whole ISR; 1: the leader; 0: do not wait at all. */
  readonly acks: Acks | 'all'
  /** How long a batch waits for more records (`linger.ms`; 5 since Kafka 4.0). */
  readonly lingerMs: number
  /** Upper bound of a batch, in bytes (`batch.size`). */
  readonly batchSize: number
  readonly enableIdempotence: boolean
  /** Turns on transactions. Must stay the same across restarts of the same logical producer. */
  readonly transactionalId?: string
  /** The coordinator aborts a transaction open longer than this (`transaction.timeout.ms`). */
  readonly transactionTimeoutMs: number
  readonly retryBackoffMs: number
  /** Give up on a record this long after send() (`delivery.timeout.ms`). */
  readonly deliveryTimeoutMs: number
  /** How long the leader may take to answer, acks=all included (`request.timeout.ms`). */
  readonly requestTimeoutMs: number
}

export const DEFAULT_PRODUCER_CONFIG: ProducerConfig = {
  clientId: 'producer',
  acks: 'all',
  lingerMs: 5,
  batchSize: 16_384,
  enableIdempotence: true,
  transactionTimeoutMs: 60_000,
  retryBackoffMs: 100,
  deliveryTimeoutMs: 120_000,
  requestTimeoutMs: 30_000,
}

export interface ProducerRecord {
  readonly topic: string
  readonly key?: string | null
  readonly value: string | null
  /** Overrides the partitioner. */
  readonly partition?: number
  readonly headers?: readonly Header[]
  readonly timestamp?: number
}

/** The transaction manager's states, as in the Java client. */
export type TransactionState = 'UNINITIALIZED' | 'READY' | 'IN_TRANSACTION' | 'COMMITTING' | 'ABORTING' | 'ABORTABLE_ERROR' | 'FATAL_ERROR'

export interface ConsumerGroupMetadata {
  readonly groupId: string
  readonly memberId: string
  readonly generationId: number
}

export class Producer {
  readonly config: ProducerConfig
  readonly #metadata: ClientMetadata
  readonly #accumulator: RecordAccumulator
  readonly #partitioner = new StickyPartitioner()
  readonly #acks: Acks
  readonly #inFlight = new Set<string>()
  readonly #nextSequence = new Map<string, number>()
  readonly #outstanding = new Set<Promise<unknown>>()
  #producerId = NO_PRODUCER_ID
  #producerEpoch = -1
  #initializing: Promise<void> | undefined
  #senderTimer: ReturnType<typeof setTimeout> | undefined
  #closed = false
  // Transactions
  #txnState: TransactionState = 'UNINITIALIZED'
  #txnError: unknown
  readonly #txnPartitions = new Set<string>()
  #addingPartitions: Promise<void> = Promise.resolve()

  constructor(connection: Connection, config: Partial<ProducerConfig> = {}) {
    this.config = { ...DEFAULT_PRODUCER_CONFIG, ...config }
    if (this.config.transactionalId !== undefined && !this.config.enableIdempotence) {
      throw new Error('Transactions require enableIdempotence')
    }
    this.#acks = this.config.acks === 'all' ? -1 : this.config.acks
    if (this.config.enableIdempotence && this.#acks !== -1) throw new Error('Idempotence requires acks=all')
    this.#metadata = new ClientMetadata(connection, this.config.retryBackoffMs)
    this.#accumulator = new RecordAccumulator(this.config.batchSize, this.config.lingerMs)
  }

  get producerId(): number {
    return this.#producerId
  }

  get producerEpoch(): number {
    return this.#producerEpoch
  }

  get transactionState(): TransactionState {
    return this.#txnState
  }

  // ── Sending ──────────────────────────────────────────────────────────

  /** Resolves with the record's offset once it is acknowledged (per `acks`). */
  async send(record: ProducerRecord): Promise<RecordMetadata> {
    if (this.#closed) throw new Error('Producer is closed')
    if (this.config.transactionalId !== undefined) {
      this.#assertTxnState('send', 'IN_TRANSACTION')
    } else if (this.config.enableIdempotence) {
      await (this.#initializing ??= this.#initIdempotence())
    }
    const partitions = (await this.#metadata.partitions(record.topic)).length
    const partition =
      record.partition ??
      (record.key != null ? partitionForKey(record.key, partitions) : this.#partitioner.partition(record.topic, partitions))
    const tp = { topic: record.topic, partition }
    if (this.config.transactionalId !== undefined) await this.#addPartitionToTransaction(tp)

    const delivery = this.#accumulator.append(tp, {
      key: record.key ?? null,
      value: record.value,
      timestamp: record.timestamp ?? Date.now(),
      ...(record.headers && { headers: record.headers }),
    })
    this.#outstanding.add(delivery)
    void delivery.catch(() => {}).finally(() => this.#outstanding.delete(delivery))
    this.#wakeSender()
    return delivery
  }

  /** Sends everything waiting in the accumulator now and waits for every answer. */
  async flush(): Promise<void> {
    this.#accumulator.beginFlush()
    try {
      this.#wakeSender()
      while (this.#outstanding.size > 0) await Promise.allSettled([...this.#outstanding])
    } finally {
      this.#accumulator.endFlush()
    }
  }

  async close(): Promise<void> {
    if (this.#closed) return
    await this.flush()
    this.#closed = true
    clearTimeout(this.#senderTimer)
  }

  async #initIdempotence(): Promise<void> {
    const { producerId, producerEpoch } = await this.#metadata.toAnyBroker((b) => b.initProducerId())
    this.#producerId = producerId
    this.#producerEpoch = producerEpoch
  }

  // ── The sender ───────────────────────────────────────────────────────

  #wakeSender(): void {
    clearTimeout(this.#senderTimer)
    this.#senderTimer = setTimeout(() => this.#runSender(), 0)
  }

  #runSender(): void {
    const now = Date.now()
    for (const batch of this.#accumulator.drain(now, this.#inFlight)) void this.#sendBatch(batch)
    const next = this.#accumulator.nextReadyInMs(now)
    if (next !== undefined) {
      clearTimeout(this.#senderTimer)
      this.#senderTimer = setTimeout(() => this.#runSender(), Math.max(next, 1))
    }
  }

  async #sendBatch(batch: ProducerBatch): Promise<void> {
    const key = tpKey(batch.tp)
    this.#inFlight.add(key)
    const idempotent = this.config.enableIdempotence
    if (idempotent && batch.baseSequence === undefined) {
      batch.baseSequence = this.#nextSequence.get(key) ?? 0
      this.#nextSequence.set(key, batch.baseSequence + batch.records.length)
    }
    const partitions = (await this.#metadata.partitions(batch.tp.topic).catch(() => [])).length
    this.#partitioner.onBatchSent(batch.tp.topic, batch.tp.partition, partitions)
    try {
      batch.attempts++
      const { baseOffset } = await this.#metadata.toLeader(batch.tp, (b) =>
        b.produce(
          batch.tp,
          {
            producerId: idempotent ? this.#producerId : NO_PRODUCER_ID,
            producerEpoch: idempotent ? this.#producerEpoch : -1,
            baseSequence: batch.baseSequence ?? NO_SEQUENCE,
            isTransactional: this.config.transactionalId !== undefined,
            isControl: false,
            records: batch.records,
          },
          this.#acks,
          this.config.requestTimeoutMs,
        ),
      )
      batch.complete(baseOffset)
    } catch (error) {
      if (isRetriable(error) && Date.now() - batch.createdAt < this.config.deliveryTimeoutMs) {
        // Same batch, same sequence: if the first try was written after all, the leader will know.
        await sleep(this.config.retryBackoffMs)
        this.#accumulator.reenqueue(batch)
      } else {
        this.#onBatchFailed(error)
        batch.fail(error)
      }
    } finally {
      this.#inFlight.delete(key)
      this.#wakeSender()
    }
  }

  #onBatchFailed(error: unknown): void {
    if (this.config.transactionalId === undefined) return
    if (hasCode(error, 'PRODUCER_FENCED', 'INVALID_PRODUCER_EPOCH')) this.#fail('FATAL_ERROR', error)
    else if (this.#txnState === 'IN_TRANSACTION') this.#fail('ABORTABLE_ERROR', error)
  }

  // ── Transactions ─────────────────────────────────────────────────────

  #assertTxnState(operation: string, ...allowed: TransactionState[]): void {
    if (this.config.transactionalId === undefined) throw new Error(`${operation}: no transactionalId configured`)
    if (this.#txnState === 'FATAL_ERROR') throw this.#txnError
    if (!allowed.includes(this.#txnState)) {
      throw new KafkaError('INVALID_TXN_STATE', `Cannot ${operation} in state ${this.#txnState}`)
    }
  }

  #fail(state: 'ABORTABLE_ERROR' | 'FATAL_ERROR', error: unknown): void {
    if (this.#txnState === 'FATAL_ERROR') return
    this.#txnState = state
    this.#txnError = error
  }

  /** Talks to this producer's transaction coordinator; a fencing answer makes the producer unusable. */
  async #toCoordinator<T>(call: (broker: Broker) => T | Promise<T>): Promise<T> {
    try {
      return await this.#metadata.toCoordinator('transaction', this.config.transactionalId!, call, this.config.deliveryTimeoutMs)
    } catch (error) {
      if (hasCode(error, 'PRODUCER_FENCED', 'INVALID_PRODUCER_EPOCH')) this.#fail('FATAL_ERROR', error)
      throw error
    }
  }

  /**
   * Gets a producer id and a new epoch for the transactional id. Any other
   * producer using the same id is fenced from now on, and whatever it left
   * open is aborted.
   */
  async initTransactions(): Promise<void> {
    this.#assertTxnState('initTransactions', 'UNINITIALIZED')
    const transactionalId = this.config.transactionalId!
    const { producerId, producerEpoch } = await this.#toCoordinator((b) =>
      b.initProducerId(transactionalId, this.config.transactionTimeoutMs),
    )
    this.#producerId = producerId
    this.#producerEpoch = producerEpoch
    this.#nextSequence.clear() // a new epoch starts sequences at 0
    this.#txnState = 'READY'
  }

  beginTransaction(): void {
    this.#assertTxnState('beginTransaction', 'READY')
    this.#txnPartitions.clear()
    this.#txnState = 'IN_TRANSACTION'
  }

  /** AddPartitionsToTxn before the first record to a partition. Calls are chained so they never race. */
  async #addPartitionToTransaction(tp: TopicPartition): Promise<void> {
    const add = this.#addingPartitions.then(async () => {
      if (this.#txnPartitions.has(tpKey(tp))) return
      const { transactionalId } = this.config
      await this.#toCoordinator((b) => b.transactions.addPartitions(transactionalId!, this.#producerId, this.#producerEpoch, [tp]))
      this.#txnPartitions.add(tpKey(tp))
    })
    this.#addingPartitions = add.catch(() => {})
    try {
      await add
    } catch (error) {
      this.#fail(hasCode(error, 'PRODUCER_FENCED') ? 'FATAL_ERROR' : 'ABORTABLE_ERROR', error)
      throw error
    }
  }

  /**
   * Commits consumer offsets as part of the transaction: the consumed input
   * and the produced output commit together, or not at all.
   */
  async sendOffsetsToTransaction(offsets: readonly CommittedOffset[], group: ConsumerGroupMetadata): Promise<void> {
    this.#assertTxnState('sendOffsetsToTransaction', 'IN_TRANSACTION')
    const { transactionalId } = this.config
    const producer = { producerId: this.#producerId, producerEpoch: this.#producerEpoch }
    await this.#toCoordinator((b) => b.transactions.addOffsets(transactionalId!, producer.producerId, producer.producerEpoch, group.groupId))
    this.#txnPartitions.add(`offsets:${group.groupId}`)
    await this.#metadata.toCoordinator(
      'group',
      group.groupId,
      (b) => b.groups.txnCommitOffsets(group.groupId, producer, group, offsets),
      this.config.deliveryTimeoutMs,
    )
  }

  /** Flushes, then asks the coordinator to commit. Any failed send in the transaction makes this throw: abort instead. */
  async commitTransaction(): Promise<void> {
    this.#assertTxnState('commitTransaction', 'IN_TRANSACTION', 'ABORTABLE_ERROR')
    await this.flush()
    if (this.#txnState !== 'IN_TRANSACTION') throw this.#txnError
    this.#txnState = 'COMMITTING'
    await this.#endTransaction(true)
  }

  async abortTransaction(): Promise<void> {
    this.#assertTxnState('abortTransaction', 'IN_TRANSACTION', 'ABORTABLE_ERROR')
    this.#txnState = 'ABORTING'
    await this.flush() // what is in flight must land before the marker, or it would be after it
    await this.#endTransaction(false)
  }

  async #endTransaction(commit: boolean): Promise<void> {
    const { transactionalId } = this.config
    try {
      if (this.#txnPartitions.size > 0) {
        await this.#toCoordinator((b) => b.transactions.endTxn(transactionalId!, this.#producerId, this.#producerEpoch, commit))
      }
      this.#txnState = 'READY'
    } catch (error) {
      if (this.#txnState !== 'FATAL_ERROR') this.#fail('ABORTABLE_ERROR', error)
      throw error
    }
  }
}
