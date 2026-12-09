/**
 * Which partition a record goes to.
 *
 * With a key: `murmur2(key) % partitions`, the same function the Java
 * client uses, so records with the same key always land in the same
 * partition, and so in order. This is why the partition count of a keyed
 * topic should not change: every key would move.
 *
 * Without a key: the *sticky* partitioner (KIP-480). Spreading keyless
 * records round-robin makes many small batches; sticking to one partition
 * until its batch is sent makes few full ones, and the load still evens
 * out over time.
 */

/** Kafka's `Utils.murmur2`: 32-bit MurmurHash2 with Kafka's seed, over the UTF-8 bytes. */
export function murmur2(key: string): number {
  const data = new TextEncoder().encode(key)
  const length = data.length
  const m = 0x5bd1e995
  let h = 0x9747b28c ^ length
  const length4 = length >> 2
  for (let i = 0; i < length4; i++) {
    const i4 = i * 4
    let k = data[i4]! | (data[i4 + 1]! << 8) | (data[i4 + 2]! << 16) | (data[i4 + 3]! << 24)
    k = Math.imul(k, m)
    k ^= k >>> 24
    k = Math.imul(k, m)
    h = Math.imul(h, m) ^ k
  }
  const tail = length & ~3
  switch (length % 4) {
    case 3:
      h ^= data[tail + 2]! << 16
    // falls through
    case 2:
      h ^= data[tail + 1]! << 8
    // falls through
    case 1:
      h ^= data[tail]!
      h = Math.imul(h, m)
  }
  h ^= h >>> 13
  h = Math.imul(h, m)
  h ^= h >>> 15
  return h | 0
}

/** Kafka's `Utils.toPositive`: clears the sign bit (not Math.abs). */
export const toPositive = (n: number): number => n & 0x7fffffff

export function partitionForKey(key: string, partitions: number): number {
  return toPositive(murmur2(key)) % partitions
}

export class StickyPartitioner {
  readonly #sticky = new Map<string, number>()

  partition(topic: string, partitions: number): number {
    let partition = this.#sticky.get(topic)
    if (partition === undefined || partition >= partitions) {
      partition = Math.floor(Math.random() * partitions)
      this.#sticky.set(topic, partition)
    }
    return partition
  }

  /** The sticky partition's batch was sent: the next keyless records start a batch elsewhere. */
  onBatchSent(topic: string, partition: number, partitions: number): void {
    if (this.#sticky.get(topic) !== partition || partitions < 2) return
    const next = Math.floor(Math.random() * (partitions - 1))
    this.#sticky.set(topic, next >= partition ? next + 1 : next)
  }
}
