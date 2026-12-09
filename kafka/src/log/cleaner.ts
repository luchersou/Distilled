/**
 * The log cleaner: compaction for topics with `cleanup.policy=compact`.
 *
 * A compacted topic is a table written as a changelog. Compaction keeps,
 * for every key, only its latest value, so the log stops growing with
 * history and still rebuilds the whole table when read from the start.
 * `__consumer_offsets` and `__transaction_state` are compacted: a
 * coordinator recovers its state by reading one.
 *
 * Two passes over the closed segments:
 *
 * 1. Build an offset map: key → offset of its latest record.
 * 2. Copy each segment, keeping a record only if it is that latest one.
 *    A tombstone (null value) is itself the latest value, so it stays for
 *    `delete.retention.ms`: long enough for consumers to see the delete.
 *    After that it goes too, and the key is gone.
 *
 * Offsets are never changed. The copies have gaps, and readers skip them.
 * The active segment and anything not yet stable (above the high watermark
 * or inside an open transaction) are left alone. Records of aborted
 * transactions are dropped, and never counted as a key's latest value.
 */
import type { RecordBatch, StoredRecord } from '../protocol.ts'
import type { Log } from './log.ts'
import { LogSegment } from './segment.ts'

export interface CleanResult {
  readonly segmentsCleaned: number
  readonly recordsRemoved: number
}

/** Compacts the log below `cleanableEnd`: the high watermark, or the first unstable offset if lower. */
export function cleanLog(log: Log, highWatermark: number, now: number = Date.now()): CleanResult {
  const unstable = log.producerState.firstUnstableOffset() ?? Infinity
  const cleanableEnd = Math.min(highWatermark, unstable, log.segments.at(-1)!.baseOffset)
  const dirty = log.segments.filter((segment) => segment.nextOffset <= cleanableEnd && segment !== log.segments.at(-1))
  if (dirty.length === 0) return { segmentsCleaned: 0, recordsRemoved: 0 }

  const aborted = log.abortedTransactions(log.logStartOffset, cleanableEnd)
  const isAborted = (batch: RecordBatch) =>
    batch.isTransactional &&
    !batch.isControl &&
    aborted.some((txn) => txn.producerId === batch.producerId && txn.firstOffset <= batch.baseOffset && batch.baseOffset <= txn.lastOffset)

  // Pass 1: the offset map. Kafka uses a fixed-size hash table of key digests.
  const latest = new Map<string, number>()
  for (const segment of dirty) {
    for (const batch of segment.batches) {
      if (batch.isControl || isAborted(batch)) continue
      for (const record of batch.records) if (record.key !== null) latest.set(record.key, record.offset)
    }
  }

  // Pass 2: copy what survives into new segments with the same base offsets.
  let removed = 0
  const cleaned = dirty.map((segment) => {
    const copy = new LogSegment(segment.baseOffset, segment.indexIntervalBytes, segment.createdAt)
    const tombstonesExpired = now - segment.largestTimestamp > log.config.deleteRetentionMs
    for (const batch of segment.batches) {
      if (batch.isControl) {
        copy.append(batch)
        continue
      }
      const keep = (record: StoredRecord) =>
        !isAborted(batch) &&
        (record.key === null || latest.get(record.key) === record.offset) &&
        !(record.value === null && tombstonesExpired)
      const records = batch.records.filter(keep)
      removed += batch.records.length - records.length
      // An emptied batch disappears; its offsets become a gap.
      if (records.length > 0) copy.append({ ...batch, records })
    }
    return copy
  })
  log.replaceSegments(dirty.length, cleaned)
  return { segmentsCleaned: dirty.length, recordsRemoved: removed }
}
