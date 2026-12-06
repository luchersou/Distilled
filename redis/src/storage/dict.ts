/**
 * A hash table with *incremental rehashing* — Redis's `dict`.
 *
 * Every hash table eventually fills up and must grow, which means moving
 * every entry into a bigger bucket array. Done in one go, that is O(n): with
 * millions of keys, one unlucky SET would freeze a single-threaded server
 * for a noticeable time, stalling every connected client.
 *
 * Redis avoids that pause by keeping *two* tables while resizing:
 *
 *   tables[0] (old, 4 buckets)        tables[1] (new, 8 buckets)
 *   [0] ─ (moved)                     [0] ─ a
 *   [1] ─ (moved)          ───────►   [1] ─ e
 *   [2] ─ c ─ g   ◄── rehashIndex     [2]
 *   [3] ─ d                           ...
 *
 * Every operation also moves one bucket from the old table to the new one
 * (`#rehashStep`). Lookups check both tables; inserts go to the new one.
 * When the old table is empty, the new one replaces it. The cost of growing
 * is spread across many operations instead of paid at once.
 *
 * (A JS `Map` would hide all of this, which is exactly why the keyspace uses
 * this class instead.)
 */

interface Entry<V> {
  readonly key: string
  value: V
  next: Entry<V> | null
}

class HashTable<V> {
  readonly buckets: Array<Entry<V> | null>
  used = 0

  constructor(size: number) {
    this.buckets = new Array<Entry<V> | null>(size).fill(null)
  }

  /** Sizes are powers of two, so `hash & mask` is a cheap `hash % size`. */
  get mask(): number {
    return this.buckets.length - 1
  }
}

const INITIAL_SIZE = 4
/** Shrink when less than 1/8 of the buckets are used (Redis's HASHTABLE_MIN_FILL). */
const MIN_FILL = 8
/** Give up a rehash step after visiting this many empty buckets per bucket moved. */
const EMPTY_VISITS_PER_STEP = 10

export class Dict<V> {
  #tables: [HashTable<V>, HashTable<V> | null] = [new HashTable(INITIAL_SIZE), null]
  /** Next bucket of tables[0] to move, or -1 when not rehashing. */
  #rehashIndex = -1

  get size(): number {
    return this.#tables[0].used + (this.#tables[1]?.used ?? 0)
  }

  get isRehashing(): boolean {
    return this.#rehashIndex !== -1
  }

  /** Bucket counts of both tables; exposed for tests and for learning. */
  get tableSizes(): [number, number] {
    return [this.#tables[0].buckets.length, this.#tables[1]?.buckets.length ?? 0]
  }

  get(key: string): V | undefined {
    this.#rehashStep()
    return this.#find(key)?.value
  }

  has(key: string): boolean {
    this.#rehashStep()
    return this.#find(key) !== undefined
  }

  /** Returns true if the key was new. */
  set(key: string, value: V): boolean {
    this.#rehashStep()
    const existing = this.#find(key)
    if (existing) {
      existing.value = value
      return false
    }

    this.#expandIfNeeded()
    // While rehashing, new keys go straight to the new table, so the old
    // one only ever shrinks and the rehash is guaranteed to finish.
    const table = this.#tables[1] ?? this.#tables[0]
    const index = hash(key) & table.mask
    table.buckets[index] = { key, value, next: table.buckets[index] ?? null }
    table.used++
    return true
  }

  delete(key: string): boolean {
    this.#rehashStep()
    for (const table of this.#tables) {
      if (!table) continue
      const index = hash(key) & table.mask
      let previous: Entry<V> | null = null
      for (let entry = table.buckets[index] ?? null; entry; previous = entry, entry = entry.next) {
        if (entry.key !== key) continue
        if (previous) previous.next = entry.next
        else table.buckets[index] = entry.next
        table.used--
        this.#shrinkIfNeeded()
        return true
      }
    }
    return false
  }

  clear(): void {
    this.#tables = [new HashTable(INITIAL_SIZE), null]
    this.#rehashIndex = -1
  }

  /** Iterates both tables. Like Redis's "unsafe" iterator, do not mutate while iterating. */
  *entries(): IterableIterator<[string, V]> {
    for (const table of this.#tables) {
      if (!table) continue
      for (let bucket of table.buckets) {
        for (; bucket; bucket = bucket.next) yield [bucket.key, bucket.value]
      }
    }
  }

  *keys(): IterableIterator<string> {
    for (const [key] of this.entries()) yield key
  }

  /**
   * A random key, used by active expiration to *sample* keys. It picks a
   * random non-empty bucket, then a random entry in its chain. That is not
   * perfectly uniform (entries in long chains are less likely), but it is
   * O(1) on average, and Redis accepts the same trade-off.
   */
  randomKey(): string | undefined {
    if (this.size === 0) return undefined
    const [old, next] = this.#tables
    let bucket: Entry<V> | null = null
    while (!bucket) {
      if (next) {
        // Buckets of the old table before rehashIndex are known to be empty: skip them.
        const span = old.buckets.length + next.buckets.length - this.#rehashIndex
        const index = this.#rehashIndex + randomInt(span)
        bucket = (index >= old.buckets.length ? next.buckets[index - old.buckets.length] : old.buckets[index]) ?? null
      } else {
        bucket = old.buckets[randomInt(old.buckets.length)] ?? null
      }
    }
    const chain: Entry<V>[] = []
    for (let entry: Entry<V> | null = bucket; entry; entry = entry.next) chain.push(entry)
    return chain[randomInt(chain.length)]!.key
  }

  #find(key: string): Entry<V> | undefined {
    for (const table of this.#tables) {
      if (!table) continue
      for (let entry = table.buckets[hash(key) & table.mask] ?? null; entry; entry = entry.next) {
        if (entry.key === key) return entry
      }
    }
    return undefined
  }

  #expandIfNeeded(): void {
    const table = this.#tables[0]
    if (!this.isRehashing && table.used >= table.buckets.length) {
      this.#startResize(table.used * 2)
    }
  }

  #shrinkIfNeeded(): void {
    const table = this.#tables[0]
    if (!this.isRehashing && table.buckets.length > INITIAL_SIZE && table.used * MIN_FILL < table.buckets.length) {
      this.#startResize(Math.max(table.used, INITIAL_SIZE))
    }
  }

  /** Allocates the second table; the entries move over later, a bucket at a time. */
  #startResize(minSize: number): void {
    let size = INITIAL_SIZE
    while (size < minSize) size *= 2
    if (size === this.#tables[0].buckets.length) return
    this.#tables[1] = new HashTable(size)
    this.#rehashIndex = 0
  }

  /** Moves one bucket from the old table to the new one. */
  #rehashStep(): void {
    const [old, next] = this.#tables
    if (!next) return

    let emptyVisits = EMPTY_VISITS_PER_STEP
    while (old.used > 0 && old.buckets[this.#rehashIndex] === null) {
      this.#rehashIndex++
      if (--emptyVisits === 0) return // bounded work per call, even over long empty stretches
    }

    if (old.used > 0) {
      let entry = old.buckets[this.#rehashIndex] ?? null
      while (entry) {
        const following: Entry<V> | null = entry.next
        const index = hash(entry.key) & next.mask
        entry.next = next.buckets[index] ?? null
        next.buckets[index] = entry
        old.used--
        next.used++
        entry = following
      }
      old.buckets[this.#rehashIndex] = null
      this.#rehashIndex++
    }

    if (old.used === 0) {
      this.#tables = [next, null]
      this.#rehashIndex = -1
    }
  }
}

/**
 * FNV-1a, a simple and decent string hash. Redis uses SipHash with a random
 * seed instead, so attackers cannot craft keys that all land in one bucket
 * (hash flooding). FNV keeps the model short.
 */
function hash(key: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return h >>> 0
}

function randomInt(max: number): number {
  return Math.floor(Math.random() * max)
}
