/**
 * The vocabulary shared by brokers and clients: records, batches, topic
 * partitions and error codes.
 *
 * Kafka never stores a lone record. Producers send *batches*, the leader
 * writes each batch to the log as it arrived, followers copy batches and
 * consumers receive batches. The fields that make idempotence and
 * transactions work (producer id, epoch, sequence, the transactional and
 * control flags) live on the batch, not on the record.
 */

export interface TopicPartition {
  readonly topic: string
  readonly partition: number
}

/** Kafka's own `TopicPartition.toString()`: `orders-0`. */
export const tpKey = (tp: TopicPartition): string => `${tp.topic}-${tp.partition}`

export interface Header {
  readonly key: string
  readonly value: string
}

/** What a producer sends. Kafka stores bytes; this model stores strings. */
export interface Record {
  readonly key: string | null
  /** `null` is a tombstone: in a compacted topic it deletes the key. */
  readonly value: string | null
  readonly timestamp: number
  readonly headers?: readonly Header[]
}

/** A record in the log: it now has an offset. */
export interface StoredRecord extends Record {
  readonly offset: number
}

export const NO_PRODUCER_ID = -1
export const NO_SEQUENCE = -1

/**
 * A batch as a producer builds it, before the leader gives it offsets.
 * Producers that are not idempotent send `producerId: -1`.
 */
export interface BatchInput {
  readonly producerId: number
  readonly producerEpoch: number
  /** Sequence of the first record; the next batch must start where this one ends. */
  readonly baseSequence: number
  /** Written inside a transaction: invisible to read_committed consumers until the marker. */
  readonly isTransactional: boolean
  /** A transaction marker, written by the broker, never by a producer. */
  readonly isControl: boolean
  readonly records: readonly Record[]
}

/** A batch in the log (format v2). */
export interface RecordBatch extends Omit<BatchInput, 'records'> {
  readonly baseOffset: number
  /**
   * Kept even when compaction removes records from the batch, so the next
   * offset is never reused.
   */
  readonly lastOffset: number
  /** Epoch of the leader that wrote it: the follower's tool to find where its log diverged. */
  readonly partitionLeaderEpoch: number
  readonly records: readonly StoredRecord[]
}

/** A transaction marker is a control batch with one record whose key says COMMIT or ABORT. */
export type ControlType = 'COMMIT' | 'ABORT'

export function controlType(batch: RecordBatch): ControlType {
  return batch.records[0]!.key as ControlType
}

const BATCH_OVERHEAD = 61 // the v2 batch header, in bytes
const RECORD_OVERHEAD = 10

export function recordSize(record: Record): number {
  let size = RECORD_OVERHEAD + (record.key?.length ?? 0) + (record.value?.length ?? 0)
  for (const header of record.headers ?? []) size += header.key.length + header.value.length
  return size
}

export function batchSize(batch: { readonly records: readonly Record[] }): number {
  return batch.records.reduce((size, record) => size + recordSize(record), BATCH_OVERHEAD)
}

// ── Errors ─────────────────────────────────────────────────────────────

/**
 * The error codes this model uses, and whether a client may retry. A
 * retriable error means "the cluster is moving, ask again": a leader
 * changed, a coordinator is loading. The rest are answers.
 */
const ERRORS = {
  NETWORK_EXCEPTION: true,
  REQUEST_TIMED_OUT: true,
  NOT_LEADER_OR_FOLLOWER: true,
  FENCED_LEADER_EPOCH: true,
  UNKNOWN_TOPIC_OR_PARTITION: true,
  LEADER_NOT_AVAILABLE: true,
  NOT_ENOUGH_REPLICAS: true,
  NOT_COORDINATOR: true,
  COORDINATOR_NOT_AVAILABLE: true,
  COORDINATOR_LOAD_IN_PROGRESS: true,
  CONCURRENT_TRANSACTIONS: true,
  UNSTABLE_OFFSET_COMMIT: true,
  REBALANCE_IN_PROGRESS: false,
  OFFSET_OUT_OF_RANGE: false,
  OUT_OF_ORDER_SEQUENCE_NUMBER: false,
  INVALID_PRODUCER_EPOCH: false,
  PRODUCER_FENCED: false,
  INVALID_TXN_STATE: false,
  UNKNOWN_MEMBER_ID: false,
  ILLEGAL_GENERATION: false,
  INCONSISTENT_GROUP_PROTOCOL: false,
  TOPIC_ALREADY_EXISTS: false,
  INVALID_REPLICATION_FACTOR: false,
  INVALID_UPDATE_VERSION: false,
  STALE_BROKER_EPOCH: false,
  BROKER_NOT_AVAILABLE: false,
} as const

export type ErrorCode = keyof typeof ERRORS

export class KafkaError extends Error {
  override readonly name = 'KafkaError'
  readonly code: ErrorCode

  constructor(code: ErrorCode, message: string = code) {
    super(message)
    this.code = code
  }

  get retriable(): boolean {
    return ERRORS[this.code]
  }
}

export function isRetriable(error: unknown): boolean {
  return error instanceof KafkaError && error.retriable
}

export function hasCode(error: unknown, ...codes: ErrorCode[]): error is KafkaError {
  return error instanceof KafkaError && codes.includes(error.code)
}

// ── Small shared helpers ───────────────────────────────────────────────

/** Java's `String.hashCode()`, which Kafka uses to place a group or a transactional id. */
export function javaHashCode(text: string): number {
  let hash = 0
  for (let i = 0; i < text.length; i++) hash = (Math.imul(31, hash) + text.charCodeAt(i)) | 0
  return hash
}

/** Kafka's `Utils.abs`: unlike Math.abs on an int, never negative for the smallest int. */
export const javaAbs = (n: number): number => (n === -0x80000000 ? 0 : Math.abs(n))

/** The partition a group or transactional id lives on, in its internal topic. */
export const coordinatorPartition = (key: string, partitions: number): number => javaAbs(javaHashCode(key)) % partitions

export interface Deferred<T> {
  readonly promise: Promise<T>
  resolve(value: T): void
  reject(error: unknown): void
}

export function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  promise.catch(() => {}) // a waiter nobody awaits anymore must not crash the process
  return { promise, resolve, reject }
}

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
