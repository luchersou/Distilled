/**
 * The record accumulator: where `send()` puts records before the network.
 *
 * `send()` does not send. It appends the record to the open batch of its
 * partition and returns a promise. A background sender takes a batch when
 * it is full (`batch.size`) or old enough (`linger.ms`) and ships it in one
 * request. Waiting a few milliseconds to fill batches is the trade Kafka
 * makes everywhere: a little latency for far fewer, far larger requests.
 */
import { batchSize, deferred, recordSize, tpKey, type Deferred, type Record, type TopicPartition } from '../protocol.ts'

export interface RecordMetadata extends TopicPartition {
  /** -1 with acks=0: nobody told the producer where it went. */
  readonly offset: number
}

export class ProducerBatch {
  readonly tp: TopicPartition
  readonly records: Record[] = []
  readonly deliveries: Deferred<RecordMetadata>[] = []
  readonly createdAt = Date.now()
  /** Given when the batch is first sent, and kept for every retry: that is what makes a retry recognisable. */
  baseSequence: number | undefined
  attempts = 0

  constructor(tp: TopicPartition) {
    this.tp = tp
  }

  get size(): number {
    return batchSize(this)
  }

  complete(baseOffset: number): void {
    this.deliveries.forEach((delivery, i) =>
      delivery.resolve({ ...this.tp, offset: baseOffset < 0 ? -1 : baseOffset + i }),
    )
  }

  fail(error: unknown): void {
    for (const delivery of this.deliveries) delivery.reject(error)
  }
}

export class RecordAccumulator {
  readonly #queues = new Map<string, ProducerBatch[]>()
  readonly #batchSize: number
  readonly #lingerMs: number
  #flushing = 0

  constructor(batchSize: number, lingerMs: number) {
    this.#batchSize = batchSize
    this.#lingerMs = lingerMs
  }

  append(tp: TopicPartition, record: Record): Promise<RecordMetadata> {
    const key = tpKey(tp)
    let queue = this.#queues.get(key)
    if (!queue) this.#queues.set(key, (queue = []))
    let batch = queue.at(-1)
    if (!batch || (batch.records.length > 0 && batch.size + recordSize(record) > this.#batchSize)) {
      queue.push((batch = new ProducerBatch(tp)))
    }
    const delivery = deferred<RecordMetadata>()
    batch.records.push(record)
    batch.deliveries.push(delivery)
    return delivery.promise
  }

  /**
   * Takes the batches the sender may ship now: the head of each partition's
   * queue, if that partition has nothing in flight and the batch is full,
   * lingered long enough, or a flush is asking for everything.
   */
  drain(now: number, inFlight: ReadonlySet<string>): ProducerBatch[] {
    const ready: ProducerBatch[] = []
    for (const [key, queue] of this.#queues) {
      const head = queue[0]
      if (!head || inFlight.has(key)) continue
      const full = queue.length > 1 || head.size >= this.#batchSize
      if (full || now - head.createdAt >= this.#lingerMs || this.#flushing > 0) ready.push(queue.shift()!)
    }
    return ready
  }

  /** Milliseconds until the oldest waiting batch has lingered enough. */
  nextReadyInMs(now: number): number | undefined {
    let next: number | undefined
    for (const queue of this.#queues.values()) {
      const head = queue[0]
      if (head) next = Math.min(next ?? Infinity, Math.max(0, head.createdAt + this.#lingerMs - now))
    }
    return next
  }

  /** A retry goes back to the front: it must be sent before anything that came after it. */
  reenqueue(batch: ProducerBatch): void {
    this.#queues.get(tpKey(batch.tp))!.unshift(batch)
  }

  get hasUnsent(): boolean {
    return [...this.#queues.values()].some((queue) => queue.length > 0)
  }

  beginFlush(): void {
    this.#flushing++
  }

  endFlush(): void {
    this.#flushing--
  }

  failAll(error: unknown): void {
    for (const queue of this.#queues.values()) for (const batch of queue.splice(0)) batch.fail(error)
  }
}
