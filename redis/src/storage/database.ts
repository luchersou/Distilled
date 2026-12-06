/**
 * One logical database (`SELECT 0..15`): the keyspace plus expiration.
 *
 * TTLs live in a *separate* dict (key -> absolute expiry time in ms) rather
 * than inside each value. Most keys have no TTL, so they pay nothing, and
 * the expiration cycle can sample keys-with-a-TTL directly instead of
 * scanning the whole keyspace.
 *
 * Expired keys are removed in two complementary ways:
 *
 *  - Lazily: every lookup first checks the key's TTL and deletes it if it
 *    has passed. A client can therefore never read an expired value.
 *  - Actively: `activeExpireCycle` (run by the server's timer) samples random
 *    keys with a TTL and deletes the expired ones. Without it, keys that are
 *    never read again would sit in memory forever.
 */
import { Dict } from './dict.ts'
import type { RedisObject } from './redis-object.ts'

export interface DatabaseOptions {
  /** Current time in ms. Injectable so tests can move time forward. */
  readonly now: () => number
  /** Called for every key removed because it expired (the server logs a DEL to the AOF). */
  readonly onExpired?: (key: string) => void
}

/** Keys sampled per round (Redis's ACTIVE_EXPIRE_CYCLE_KEYS_PER_LOOP). */
const SAMPLE_SIZE = 20
/** Keep going while more than this fraction of a sample was expired. */
const REPEAT_THRESHOLD = 0.25
/** Upper bound on rounds per cycle, so one cycle cannot block the server for long. */
const MAX_ROUNDS = 16

export class Database {
  readonly id: number
  readonly #keys = new Dict<RedisObject>()
  readonly #expires = new Dict<number>()
  readonly #now: () => number
  readonly #onExpired: (key: string) => void

  constructor(id: number, options: DatabaseOptions) {
    this.id = id
    this.#now = options.now
    this.#onExpired = options.onExpired ?? (() => {})
  }

  get size(): number {
    return this.#keys.size
  }

  get expiresCount(): number {
    return this.#expires.size
  }

  /** Every read goes through here, which is what makes expiration lazy. */
  lookup(key: string): RedisObject | undefined {
    this.#expireIfNeeded(key)
    return this.#keys.get(key)
  }

  exists(key: string): boolean {
    return this.lookup(key) !== undefined
  }

  /**
   * Stores a value. Like Redis's `setKey`, overwriting a key also clears its
   * TTL (a plain `SET` makes a key persistent) unless `keepTtl` is set.
   */
  set(key: string, value: RedisObject, options: { keepTtl?: boolean } = {}): void {
    this.#keys.set(key, value)
    if (!options.keepTtl) this.#expires.delete(key)
  }

  delete(key: string): boolean {
    this.#expires.delete(key)
    return this.#keys.delete(key)
  }

  flush(): void {
    this.#keys.clear()
    this.#expires.clear()
  }

  /** Sets an absolute expiry time (ms since epoch). The key must exist. */
  setExpire(key: string, at: number): void {
    this.#expires.set(key, at)
  }

  /** Absolute expiry time, or undefined for a persistent (or missing) key. */
  getExpire(key: string): number | undefined {
    return this.#expires.get(key)
  }

  persist(key: string): boolean {
    return this.#expires.delete(key)
  }

  now(): number {
    return this.#now()
  }

  /**
   * Samples random keys with a TTL and deletes the expired ones. If many of
   * the sample were expired, there are probably many more, so it samples
   * again; if few were, it stops. The work adapts to how many keys are
   * actually expiring, without ever scanning the whole keyspace.
   * Returns the number of keys deleted.
   */
  activeExpireCycle(): number {
    let deleted = 0
    for (let round = 0; round < MAX_ROUNDS; round++) {
      const sampleSize = Math.min(SAMPLE_SIZE, this.#expires.size)
      if (sampleSize === 0) break

      let expiredInSample = 0
      for (let i = 0; i < sampleSize; i++) {
        const key = this.#expires.randomKey()
        if (key !== undefined && this.#expireIfNeeded(key)) expiredInSample++
      }
      deleted += expiredInSample
      if (expiredInSample / sampleSize <= REPEAT_THRESHOLD) break
    }
    return deleted
  }

  #expireIfNeeded(key: string): boolean {
    const at = this.#expires.get(key)
    if (at === undefined || at > this.#now()) return false
    this.delete(key)
    this.#onExpired(key)
    return true
  }
}
