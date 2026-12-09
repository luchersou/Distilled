/**
 * The log: an append-only sequence of batches, split into segments.
 *
 * This is the whole storage model of Kafka. A partition is one log. Writes
 * only ever go to the end, every record gets the next offset, and readers
 * keep their own position. Nothing is updated in place and nothing is
 * deleted record by record: old data leaves one whole segment at a time
 * (retention) or when a segment is rewritten (compaction).
 *
 * Next to the batches, the log keeps three small structures that it can
 * always rebuild by replaying itself:
 *
 * - the producer state (idempotence, open transactions);
 * - the aborted transactions index (`.txnindex`), so read_committed
 *   consumers can skip what was rolled back;
 * - the leader epoch cache (`leader-epoch-checkpoint`): which epoch started
 *   at which offset, so a follower can find where its log and the new
 *   leader's log diverge.
 */
import { KafkaError, batchSize, type BatchInput, type RecordBatch } from '../protocol.ts'
import { ProducerStateManager, type AbortedTxn } from './producer-state.ts'
import { LogSegment } from './segment.ts'

/** Topic-level configuration, with Kafka's names in camelCase. */
export interface TopicConfig {
  /** Roll to a new segment past this size (`segment.bytes`, 1 GiB in Kafka). */
  readonly segmentBytes: number
  /** ...or this age (`segment.ms`, 7 days). */
  readonly segmentMs: number
  /** One index entry per this many bytes (`index.interval.bytes`). */
  readonly indexIntervalBytes: number
  /** `delete` drops old segments; `compact` keeps the latest value of each key. */
  readonly cleanupPolicy: 'delete' | 'compact'
  /** Delete segments older than this (`retention.ms`, 7 days); -1 keeps them forever. */
  readonly retentionMs: number
  /** Delete old segments while the log is bigger than this (`retention.bytes`); -1 means no limit. */
  readonly retentionBytes: number
  /** How long a compacted topic keeps tombstones (`delete.retention.ms`, 1 day). */
  readonly deleteRetentionMs: number
  /** With acks=all, refuse writes when fewer replicas than this are in sync (`min.insync.replicas`). */
  readonly minInsyncReplicas: number
  /** Let a replica outside the ISR become leader, losing data (`unclean.leader.election.enable`). */
  readonly uncleanLeaderElection: boolean
}

const DAY = 24 * 60 * 60 * 1000

export const DEFAULT_TOPIC_CONFIG: TopicConfig = {
  segmentBytes: 1024 * 1024 * 1024,
  segmentMs: 7 * DAY,
  indexIntervalBytes: 4096,
  cleanupPolicy: 'delete',
  retentionMs: 7 * DAY,
  retentionBytes: -1,
  deleteRetentionMs: DAY,
  minInsyncReplicas: 1,
  uncleanLeaderElection: false,
}

export interface EpochEntry {
  readonly epoch: number
  readonly startOffset: number
}

export class Log {
  #segments: LogSegment[]
  #logStartOffset = 0
  readonly producerState = new ProducerStateManager()
  #aborted: AbortedTxn[] = []
  #epochs: EpochEntry[] = []

  readonly name: string
  config: TopicConfig

  constructor(name: string, config: TopicConfig) {
    this.name = name
    this.config = config
    this.#segments = [this.#newSegment(0)]
  }

  get segments(): readonly LogSegment[] {
    return this.#segments
  }

  /** The first offset still in the log. Retention moves it forward. */
  get logStartOffset(): number {
    return this.#logStartOffset
  }

  /** The offset the next record will get (LEO). */
  get logEndOffset(): number {
    return this.#segments.at(-1)!.nextOffset
  }

  get size(): number {
    return this.#segments.reduce((sum, segment) => sum + segment.size, 0)
  }

  get epochs(): readonly EpochEntry[] {
    return this.#epochs
  }

  get latestEpoch(): number {
    return this.#epochs.at(-1)?.epoch ?? -1
  }

  /** Every batch, oldest first. */
  *batches(): Generator<RecordBatch> {
    for (const segment of this.#segments) yield* segment.batches
  }

  // ── Writing ──────────────────────────────────────────────────────────

  /**
   * The leader's append: check the producer, then give the batch its
   * offsets. A duplicate (a retried batch already written) is not written
   * again; the caller gets the original offsets back.
   */
  appendAsLeader(input: BatchInput, leaderEpoch: number): { baseOffset: number; lastOffset: number; duplicate: boolean } {
    const duplicate = this.producerState.validate({ ...input, count: input.records.length })
    if (duplicate) return { ...duplicate, duplicate: true }
    const baseOffset = this.logEndOffset
    const batch: RecordBatch = {
      ...input,
      baseOffset,
      lastOffset: baseOffset + input.records.length - 1,
      partitionLeaderEpoch: leaderEpoch,
      records: input.records.map((record, i) => ({ ...record, offset: baseOffset + i })),
    }
    this.#append(batch)
    return { baseOffset, lastOffset: batch.lastOffset, duplicate: false }
  }

  /** The follower's append: batches arrive with their offsets, exactly as the leader wrote them. */
  appendAsFollower(batches: readonly RecordBatch[]): void {
    for (const batch of batches) {
      if (batch.baseOffset >= this.logEndOffset) this.#append(batch)
    }
  }

  #append(batch: RecordBatch): void {
    const active = this.#segments.at(-1)!
    const now = Date.now()
    if (
      active.size > 0 &&
      (active.size + batchSize(batch) > this.config.segmentBytes || now - active.createdAt > this.config.segmentMs)
    ) {
      this.#segments.push(this.#newSegment(batch.baseOffset))
    }
    this.#segments.at(-1)!.append(batch)
    this.assignEpochStartOffset(batch.partitionLeaderEpoch, batch.baseOffset)
    const closed = this.producerState.update(batch)
    if (closed?.aborted) this.#aborted.push(closed)
  }

  /** Remembers that `epoch` started at `offset`. A new leader calls it before writing anything. */
  assignEpochStartOffset(epoch: number, offset: number): void {
    if (epoch > this.latestEpoch) this.#epochs.push({ epoch, startOffset: offset })
  }

  #newSegment(baseOffset: number): LogSegment {
    return new LogSegment(baseOffset, this.config.indexIntervalBytes, Date.now())
  }

  // ── Reading ──────────────────────────────────────────────────────────

  /** Batches from `startOffset`, up to `maxBytes` and below `maxOffset`. */
  read(startOffset: number, maxBytes: number, maxOffset: number = this.logEndOffset): RecordBatch[] {
    if (startOffset < this.#logStartOffset || startOffset > this.logEndOffset) {
      throw new KafkaError(
        'OFFSET_OUT_OF_RANGE',
        `Offset ${startOffset} is outside [${this.#logStartOffset}, ${this.logEndOffset}] in ${this.name}`,
      )
    }
    // The segment that holds the offset: the last one starting at or before it.
    let i = this.#segments.findLastIndex((segment) => segment.baseOffset <= startOffset)
    for (i = Math.max(i, 0); i < this.#segments.length; i++) {
      const batches = this.#segments[i]!.read(startOffset, maxBytes, maxOffset)
      if (batches.length > 0) return batches
    }
    return []
  }

  /** The aborted transactions a read_committed consumer needs to filter `[from, to)`. */
  abortedTransactions(from: number, to: number): AbortedTxn[] {
    return this.#aborted.filter((txn) => txn.lastOffset >= from && txn.firstOffset < to)
  }

  /**
   * The answer to OffsetsForLeaderEpoch: where `epoch` ended in this log.
   * That is the start of the next larger epoch, or the log end if `epoch`
   * is the latest. If this log never had `epoch`, it answers for the largest
   * epoch it had before it.
   */
  endOffsetForEpoch(epoch: number): { epoch: number; endOffset: number } {
    const index = this.#epochs.findLastIndex((entry) => entry.epoch <= epoch)
    if (index < 0) return { epoch: -1, endOffset: -1 }
    const next = this.#epochs[index + 1]
    return { epoch: this.#epochs[index]!.epoch, endOffset: next ? next.startOffset : this.logEndOffset }
  }

  // ── Removing ─────────────────────────────────────────────────────────

  /**
   * Drops everything at or after `offset`. A follower does this when it
   * learns that its log diverged from the new leader's. The derived state
   * is rebuilt by replaying what is left.
   */
  truncateTo(offset: number): void {
    if (offset >= this.logEndOffset) return
    const kept = this.#segments.filter((segment) => segment.baseOffset < offset || segment === this.#segments[0])
    kept.at(-1)!.truncateTo(offset)
    this.#segments = kept
    this.#epochs = this.#epochs.filter((entry) => entry.startOffset < offset)
    this.#rebuildState()
  }

  /** Empties the log and starts it again at `offset` (a follower far behind the leader's log start). */
  truncateFullyAndStartAt(offset: number): void {
    this.#segments = [this.#newSegment(offset)]
    this.#logStartOffset = offset
    this.#epochs = []
    this.#rebuildState()
  }

  /**
   * Retention: drop the oldest segments while they are too old or the log
   * is too big. Never the active segment, and never data above the high
   * watermark, which some replica may still need.
   */
  deleteOldSegments(highWatermark: number, now: number = Date.now()): number {
    if (this.config.cleanupPolicy !== 'delete') return 0
    const { retentionMs, retentionBytes } = this.config
    let size = this.size
    let deleted = 0
    while (this.#segments.length > 1) {
      const oldest = this.#segments[0]!
      const expired = retentionMs >= 0 && now - oldest.largestTimestamp > retentionMs
      const tooBig = retentionBytes >= 0 && size - oldest.size >= retentionBytes
      if (oldest.nextOffset > highWatermark || !(expired || tooBig)) break
      this.#segments.shift()
      size -= oldest.size
      deleted++
    }
    if (deleted > 0) {
      this.#logStartOffset = this.#segments[0]!.baseOffset
      this.#aborted = this.#aborted.filter((txn) => txn.lastOffset >= this.#logStartOffset)
    }
    return deleted
  }

  /** Swaps cleaned copies in for the old segments (used by the log cleaner). */
  replaceSegments(count: number, cleaned: LogSegment[]): void {
    this.#segments = [...cleaned, ...this.#segments.slice(count)]
  }

  #rebuildState(): void {
    this.producerState.clear()
    this.#aborted = []
    for (const batch of this.batches()) {
      const closed = this.producerState.update(batch)
      if (closed?.aborted) this.#aborted.push(closed)
    }
  }
}
