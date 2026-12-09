/**
 * Producer state: what a partition remembers about each idempotent producer.
 *
 * Idempotence is three numbers on every batch: a producer id handed out by
 * the cluster, an epoch, and a sequence number per partition. The partition
 * keeps, for each producer id, its epoch and the last five batches it
 * wrote. That is enough to answer the three questions of an append:
 *
 * - Is this a zombie? An epoch older than the one on file means another
 *   instance with the same transactional id has started: fence it.
 * - Is this a retry of something already written? If the batch's sequence
 *   range matches one of the last five, return the original offset and
 *   write nothing. This is how a lost response stops causing duplicates.
 * - Is something missing? A sequence that does not follow the last one
 *   means a batch before it was lost: refuse, or order would break.
 *
 * The state is rebuilt by replaying the log (Kafka also snapshots it), so
 * followers and restarted brokers know it too. The same entries track open
 * transactions: the offset of a producer's first transactional batch, until
 * a COMMIT or ABORT marker closes it.
 */
import { KafkaError, NO_PRODUCER_ID, NO_SEQUENCE, controlType, type RecordBatch } from '../protocol.ts'

/** Kafka keeps five: the most batches a producer may have in flight to one partition. */
const RETAINED_BATCHES = 5

interface BatchMetadata {
  readonly firstSeq: number
  readonly lastSeq: number
  readonly firstOffset: number
  readonly lastOffset: number
}

interface ProducerEntry {
  epoch: number
  readonly batches: BatchMetadata[]
  /** Offset of the first batch of the open transaction, if one is open. */
  currentTxnFirstOffset: number | undefined
}

/** An aborted transaction, as the `.txnindex` file records it. */
export interface AbortedTxn {
  readonly producerId: number
  readonly firstOffset: number
  readonly lastOffset: number
}

export interface Duplicate {
  readonly baseOffset: number
  readonly lastOffset: number
}

export class ProducerStateManager {
  readonly #entries = new Map<number, ProducerEntry>()

  /**
   * Checks a batch a producer sent to the leader. Returns the offsets of the
   * original if it is a duplicate; throws if it must be refused.
   */
  validate(batch: Pick<RecordBatch, 'producerId' | 'producerEpoch' | 'baseSequence' | 'isControl' | 'isTransactional'> & { count: number }): Duplicate | undefined {
    if (batch.producerId === NO_PRODUCER_ID) return undefined
    const entry = this.#entries.get(batch.producerId)
    if (entry && batch.producerEpoch < entry.epoch) {
      throw new KafkaError(
        batch.isTransactional ? 'PRODUCER_FENCED' : 'INVALID_PRODUCER_EPOCH',
        `Producer ${batch.producerId} has epoch ${batch.producerEpoch}, but epoch ${entry.epoch} is the current one`,
      )
    }
    if (batch.isControl || batch.baseSequence === NO_SEQUENCE) return undefined
    const lastSeq = batch.baseSequence + batch.count - 1
    if (!entry || batch.producerEpoch > entry.epoch) {
      // A new producer, or a new epoch: sequences start again at zero.
      if (batch.baseSequence !== 0) throw outOfOrder(batch.producerId, batch.baseSequence, 0)
      return undefined
    }
    const duplicate = entry.batches.find((b) => b.firstSeq === batch.baseSequence && b.lastSeq === lastSeq)
    if (duplicate) return { baseOffset: duplicate.firstOffset, lastOffset: duplicate.lastOffset }
    const expected = (entry.batches.at(-1)?.lastSeq ?? -1) + 1
    if (batch.baseSequence !== expected) throw outOfOrder(batch.producerId, batch.baseSequence, expected)
    return undefined
  }

  /**
   * Records a batch that is now in the log, on the leader, on a follower or
   * while replaying. Returns the transaction a marker just closed, if any.
   */
  update(batch: RecordBatch): { producerId: number; firstOffset: number; lastOffset: number; aborted: boolean } | undefined {
    if (batch.producerId === NO_PRODUCER_ID) return undefined
    let entry = this.#entries.get(batch.producerId)
    if (!entry || batch.producerEpoch > entry.epoch) {
      entry = { epoch: batch.producerEpoch, batches: [], currentTxnFirstOffset: entry?.currentTxnFirstOffset }
      this.#entries.set(batch.producerId, entry)
    }
    if (batch.isControl) {
      const firstOffset = entry.currentTxnFirstOffset
      entry.currentTxnFirstOffset = undefined
      if (firstOffset === undefined) return undefined // a marker for a transaction with no data here
      return {
        producerId: batch.producerId,
        firstOffset,
        lastOffset: batch.lastOffset,
        aborted: controlType(batch) === 'ABORT',
      }
    }
    if (batch.isTransactional && entry.currentTxnFirstOffset === undefined) {
      entry.currentTxnFirstOffset = batch.baseOffset
    }
    if (batch.baseSequence !== NO_SEQUENCE) {
      entry.batches.push({
        firstSeq: batch.baseSequence,
        lastSeq: batch.baseSequence + (batch.lastOffset - batch.baseOffset),
        firstOffset: batch.baseOffset,
        lastOffset: batch.lastOffset,
      })
      if (entry.batches.length > RETAINED_BATCHES) entry.batches.shift()
    }
    return undefined
  }

  /** The first offset of the oldest open transaction: nothing at or after it is stable yet. */
  firstUnstableOffset(): number | undefined {
    let first: number | undefined
    for (const entry of this.#entries.values()) {
      const offset = entry.currentTxnFirstOffset
      if (offset !== undefined && (first === undefined || offset < first)) first = offset
    }
    return first
  }

  epochOf(producerId: number): number | undefined {
    return this.#entries.get(producerId)?.epoch
  }

  clear(): void {
    this.#entries.clear()
  }
}

function outOfOrder(producerId: number, got: number, expected: number): KafkaError {
  return new KafkaError(
    'OUT_OF_ORDER_SEQUENCE_NUMBER',
    `Producer ${producerId}: expected sequence ${expected}, got ${got}`,
  )
}
