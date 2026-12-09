/**
 * A log segment: one file of batches and its sparse offset index.
 *
 * On disk a partition is a folder of segment pairs named after their first
 * offset (`00000000000000000000.log` + `.index`, then
 * `00000000000000004096.log`...). Only the last segment receives writes;
 * the others are immutable, which is what makes retention (delete a whole
 * file) and compaction (rewrite a file) cheap.
 *
 * The index is *sparse*: one entry every `indexIntervalBytes` of data, not
 * one per record. To find an offset, binary search the index for the
 * closest entry at or before it, then scan forward from there. The index
 * stays small enough to keep in memory and the scan stays short.
 */
import type { RecordBatch } from '../protocol.ts'
import { batchSize } from '../protocol.ts'

interface IndexEntry {
  /** Kafka stores the offset relative to the segment's base offset, in 4 bytes. */
  readonly relativeOffset: number
  /** The byte position of the batch in the `.log` file. Here: its position in `batches`. */
  readonly position: number
}

export class LogSegment {
  readonly #batches: RecordBatch[] = []
  readonly #index: IndexEntry[] = []
  #size = 0
  #bytesSinceLastIndexEntry = 0
  #largestTimestamp = -1

  readonly baseOffset: number
  readonly indexIntervalBytes: number
  /** When the segment was opened: `segment.ms` rolls it after a while. */
  readonly createdAt: number

  constructor(baseOffset: number, indexIntervalBytes: number, createdAt: number) {
    this.baseOffset = baseOffset
    this.indexIntervalBytes = indexIntervalBytes
    this.createdAt = createdAt
  }

  get size(): number {
    return this.#size
  }

  get batches(): readonly RecordBatch[] {
    return this.#batches
  }

  get indexEntries(): number {
    return this.#index.length
  }

  get largestTimestamp(): number {
    return this.#largestTimestamp
  }

  /** The offset after the last batch: where the next segment would start. */
  get nextOffset(): number {
    const last = this.#batches.at(-1)
    return last ? last.lastOffset + 1 : this.baseOffset
  }

  append(batch: RecordBatch): void {
    if (this.#bytesSinceLastIndexEntry > this.indexIntervalBytes || this.#batches.length === 0) {
      this.#index.push({ relativeOffset: batch.baseOffset - this.baseOffset, position: this.#batches.length })
      this.#bytesSinceLastIndexEntry = 0
    }
    const size = batchSize(batch)
    this.#batches.push(batch)
    this.#size += size
    this.#bytesSinceLastIndexEntry += size
    for (const record of batch.records) this.#largestTimestamp = Math.max(this.#largestTimestamp, record.timestamp)
  }

  /**
   * Batches from the one that holds `startOffset`, up to about `maxBytes`
   * and never past `maxOffset` (exclusive). Like Kafka, the first batch is
   * returned whole even when it starts before `startOffset` or is bigger
   * than `maxBytes`: the reader skips what it does not want, and a large
   * batch can never block a consumer forever.
   */
  read(startOffset: number, maxBytes: number, maxOffset: number): RecordBatch[] {
    const out: RecordBatch[] = []
    let bytes = 0
    for (let i = this.#lookup(startOffset); i < this.#batches.length; i++) {
      const batch = this.#batches[i]!
      if (batch.lastOffset < startOffset) continue // the short forward scan
      if (batch.lastOffset >= maxOffset) break
      const size = batchSize(batch)
      if (out.length > 0 && bytes + size > maxBytes) break
      out.push(batch)
      bytes += size
    }
    return out
  }

  /** Position to start scanning from: the last index entry at or before `offset`. */
  #lookup(offset: number): number {
    const target = offset - this.baseOffset
    let lo = 0
    let hi = this.#index.length - 1
    let found = 0
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      if (this.#index[mid]!.relativeOffset <= target) {
        found = this.#index[mid]!.position
        lo = mid + 1
      } else {
        hi = mid - 1
      }
    }
    return found
  }

  /** Drops every batch at or after `offset`. Returns the bytes removed. */
  truncateTo(offset: number): number {
    const keep = this.#batches.filter((batch) => batch.baseOffset < offset)
    const before = this.#size
    this.#batches.length = 0
    this.#index.length = 0
    this.#size = 0
    this.#bytesSinceLastIndexEntry = 0
    this.#largestTimestamp = -1
    for (const batch of keep) this.append(batch)
    return before - this.#size
  }
}
