/**
 * The store: the part of Redis that BullMQ uses, kept in memory.
 *
 * BullMQ has no storage of its own. Every queue, every job and every state
 * transition lives in Redis, and the library is a set of clients that agree
 * on a key layout. Queues, workers and event listeners may run in different
 * processes on different machines: Redis is the only thing they share.
 *
 * This file stands in for that Redis server. It has the six types BullMQ
 * needs (strings, lists, hashes, sets, sorted sets and streams), key TTLs,
 * and two blocking commands (`BZPOPMIN` and `XREAD BLOCK`). Clients reach it
 * in only two ways, both asynchronous, like a request over the network:
 *
 *   - `eval(script)` runs a function against the store with nothing else
 *     running in between. This is Redis's `EVALSHA` of a Lua script. The
 *     original keeps all its logic in about 100 Lua scripts for exactly this
 *     reason: a job must move from `wait` to `active` and get its lock in
 *     one step, or two workers could take the same job.
 *   - `bzpopmin` / `xreadBlocking` park the caller until data arrives or a
 *     timeout expires, without polling.
 *
 * The store is synchronous inside, so a script cannot be interrupted: no
 * `await` can happen while it runs. That gives the same guarantee that
 * Redis's single thread gives the Lua scripts.
 */

interface Types {
  string: string
  list: string[] // index 0 is the head (LPUSH side)
  hash: Map<string, string>
  set: Set<string>
  zset: SortedSet
  stream: Stream
}

type TypeName = keyof Types
type Value = { [T in TypeName]: { type: T; value: Types[T] } }[TypeName]

export interface StreamEntry {
  readonly id: string
  readonly fields: Record<string, string>
}

interface Stream {
  entries: StreamEntry[]
  lastMs: number
  lastSeq: number
}

/** A client parked in BZPOPMIN or XREAD BLOCK. */
interface Waiter {
  /** Returns true when it was served (and must leave the queue). */
  tryServe(): boolean
}

export class WrongTypeError extends Error {
  constructor() {
    super('WRONGTYPE Operation against a key holding the wrong kind of value')
  }
}

export class MemoryRedis {
  readonly #keys = new Map<string, Value>()
  readonly #expires = new Map<string, number>()
  readonly #waiters = new Map<string, Waiter[]>()
  /** Keys written by the current script, whose blocked clients may now be served. */
  readonly #readyKeys = new Set<string>()

  // ── The two ways in ────────────────────────────────────────────────

  /**
   * Runs `script` atomically and returns its result, like `EVALSHA`.
   *
   * The `await` before running is the network: whatever the caller did
   * before this call, other clients may have run scripts in between. Inside
   * `script` nothing else can run.
   */
  async eval<T>(script: (redis: MemoryRedis) => T): Promise<T> {
    await null
    try {
      return script(this)
    } finally {
      // Redis serves blocked clients only after the command that made their
      // key ready has finished. Serving them in the middle of a script could
      // hand out an element that the rest of the script was about to remove.
      this.#serveBlockedClients()
    }
  }

  /**
   * `BZPOPMIN key timeout`: pops the member with the lowest score, waiting up
   * to `timeoutMs` for one to arrive. Resolves to `null` on timeout or abort.
   * When many clients wait on one key, the one that waited longest is served.
   */
  bzpopmin(
    key: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<{ member: string; score: number } | null> {
    return this.#block(key, timeoutMs, signal, () => this.zpopmin(key)[0] ?? null)
  }

  /**
   * `XREAD BLOCK timeout STREAMS key lastId`: returns the entries after
   * `lastId`, waiting up to `timeoutMs` for one to arrive.
   */
  xreadBlocking(key: string, lastId: string, timeoutMs: number, signal?: AbortSignal): Promise<StreamEntry[]> {
    return this.#block(key, timeoutMs, signal, () => {
      const entries = this.xread(key, lastId)
      return entries.length > 0 ? entries : null
    }).then((entries) => entries ?? [])
  }

  #block<T>(key: string, timeoutMs: number, signal: AbortSignal | undefined, attempt: () => T | null): Promise<T | null> {
    return new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const finish = (value: T | null) => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        resolve(value)
      }
      const waiter: Waiter = {
        tryServe: () => {
          const value = attempt()
          if (value === null) return false
          finish(value)
          return true
        },
      }
      const leave = () => {
        const queue = this.#waiters.get(key) ?? []
        const index = queue.indexOf(waiter)
        if (index !== -1) queue.splice(index, 1)
      }
      const onAbort = () => {
        leave()
        finish(null)
      }

      if (signal?.aborted) return resolve(null)
      if (waiter.tryServe()) return
      if (!this.#waiters.has(key)) this.#waiters.set(key, [])
      this.#waiters.get(key)!.push(waiter)
      signal?.addEventListener('abort', onAbort)
      if (Number.isFinite(timeoutMs)) {
        timer = setTimeout(() => {
          leave()
          finish(null)
        }, Math.max(timeoutMs, 0))
      }
    })
  }

  #serveBlockedClients(): void {
    for (const key of this.#readyKeys) {
      const queue = this.#waiters.get(key)
      while (queue && queue.length > 0 && queue[0]!.tryServe()) queue.shift()
    }
    this.#readyKeys.clear()
  }

  // ── Keyspace ──────────────────────────────────────────────────────

  /** Lazy expiration, as in Redis: an expired key is deleted when touched. */
  #lookup(key: string): Value | undefined {
    const expiresAt = this.#expires.get(key)
    if (expiresAt !== undefined && expiresAt <= Date.now()) {
      this.#keys.delete(key)
      this.#expires.delete(key)
    }
    return this.#keys.get(key)
  }

  #get<T extends TypeName>(key: string, type: T): Types[T] | undefined {
    const entry = this.#lookup(key)
    if (entry === undefined) return undefined
    if (entry.type !== type) throw new WrongTypeError()
    return entry.value as Types[T]
  }

  #getOrCreate<T extends TypeName>(key: string, type: T, create: () => Types[T]): Types[T] {
    let value = this.#get(key, type)
    if (value === undefined) {
      value = create()
      this.#keys.set(key, { type, value } as Value)
    }
    this.#readyKeys.add(key)
    return value
  }

  /** Redis deletes a list, hash, set or sorted set when its last element goes. */
  #deleteIfEmpty(key: string, size: number): void {
    if (size === 0) this.del(key)
  }

  exists(key: string): boolean {
    return this.#lookup(key) !== undefined
  }

  type(key: string): TypeName | 'none' {
    return this.#lookup(key)?.type ?? 'none'
  }

  del(...keys: string[]): number {
    let removed = 0
    for (const key of keys) {
      if (this.#lookup(key) !== undefined) removed++
      this.#keys.delete(key)
      this.#expires.delete(key)
    }
    return removed
  }

  /** `KEYS prefix*`. */
  keys(prefix: string): string[] {
    return [...this.#keys.keys()].filter((key) => key.startsWith(prefix) && this.exists(key))
  }

  pexpire(key: string, ms: number): boolean {
    if (!this.exists(key)) return false
    this.#expires.set(key, Date.now() + ms)
    return true
  }

  /** Milliseconds left: -2 if the key is missing, -1 if it never expires. */
  pttl(key: string): number {
    if (!this.exists(key)) return -2
    const expiresAt = this.#expires.get(key)
    return expiresAt === undefined ? -1 : expiresAt - Date.now()
  }

  // ── Strings ───────────────────────────────────────────────────────

  get(key: string): string | null {
    return this.#get(key, 'string') ?? null
  }

  /** `SET key value [PX ms]`. A plain SET clears any previous TTL. */
  set(key: string, value: string, options: { px?: number } = {}): void {
    this.#keys.set(key, { type: 'string', value })
    this.#expires.delete(key)
    if (options.px !== undefined) this.#expires.set(key, Date.now() + options.px)
  }

  incr(key: string): number {
    const next = Number(this.get(key) ?? '0') + 1
    const ttl = this.#expires.get(key)
    this.#keys.set(key, { type: 'string', value: String(next) })
    if (ttl === undefined) this.#expires.delete(key)
    return next
  }

  // ── Lists ─────────────────────────────────────────────────────────

  lpush(key: string, ...values: string[]): number {
    const list = this.#getOrCreate(key, 'list', () => [])
    for (const value of values) list.unshift(value)
    return list.length
  }

  rpush(key: string, ...values: string[]): number {
    const list = this.#getOrCreate(key, 'list', () => [])
    list.push(...values)
    return list.length
  }

  /** Pops from the tail of `source` and pushes on the head of `destination`. */
  rpoplpush(source: string, destination: string): string | null {
    const list = this.#get(source, 'list')
    if (list === undefined) return null
    const value = list.pop()!
    this.#deleteIfEmpty(source, list.length)
    this.lpush(destination, value)
    return value
  }

  /** `LREM key count value`. A negative count removes from the tail first. */
  lrem(key: string, count: number, value: string): number {
    const list = this.#get(key, 'list')
    if (list === undefined) return 0
    const limit = count === 0 ? Infinity : Math.abs(count)
    let removed = 0
    if (count >= 0) {
      for (let i = 0; i < list.length && removed < limit; ) {
        if (list[i] === value) {
          list.splice(i, 1)
          removed++
        } else i++
      }
    } else {
      for (let i = list.length - 1; i >= 0 && removed < limit; i--) {
        if (list[i] === value) {
          list.splice(i, 1)
          removed++
        }
      }
    }
    this.#deleteIfEmpty(key, list.length)
    return removed
  }

  lrange(key: string, start: number, stop: number): string[] {
    const list = this.#get(key, 'list') ?? []
    return list.slice(...toSliceRange(list.length, start, stop))
  }

  llen(key: string): number {
    return this.#get(key, 'list')?.length ?? 0
  }

  // ── Hashes ────────────────────────────────────────────────────────

  hset(key: string, fields: Record<string, string>): void {
    const hash = this.#getOrCreate(key, 'hash', () => new Map())
    for (const [field, value] of Object.entries(fields)) hash.set(field, value)
  }

  hget(key: string, field: string): string | null {
    return this.#get(key, 'hash')?.get(field) ?? null
  }

  hgetall(key: string): Record<string, string> {
    return Object.fromEntries(this.#get(key, 'hash') ?? [])
  }

  hdel(key: string, ...fields: string[]): number {
    const hash = this.#get(key, 'hash')
    if (hash === undefined) return 0
    const removed = fields.filter((field) => hash.delete(field)).length
    this.#deleteIfEmpty(key, hash.size)
    return removed
  }

  hincrby(key: string, field: string, by: number): number {
    const hash = this.#getOrCreate(key, 'hash', () => new Map())
    const next = Number(hash.get(field) ?? '0') + by
    hash.set(field, String(next))
    return next
  }

  // ── Sets ──────────────────────────────────────────────────────────

  sadd(key: string, ...members: string[]): number {
    const set = this.#getOrCreate(key, 'set', () => new Set())
    const before = set.size
    for (const member of members) set.add(member)
    return set.size - before
  }

  srem(key: string, ...members: string[]): number {
    const set = this.#get(key, 'set')
    if (set === undefined) return 0
    const removed = members.filter((member) => set.delete(member)).length
    this.#deleteIfEmpty(key, set.size)
    return removed
  }

  smembers(key: string): string[] {
    return [...(this.#get(key, 'set') ?? [])]
  }

  scard(key: string): number {
    return this.#get(key, 'set')?.size ?? 0
  }

  // ── Sorted sets ───────────────────────────────────────────────────

  zadd(key: string, score: number, member: string): void {
    this.#getOrCreate(key, 'zset', () => new SortedSet()).add(member, score)
  }

  zrem(key: string, ...members: string[]): number {
    const zset = this.#get(key, 'zset')
    if (zset === undefined) return 0
    const removed = members.filter((member) => zset.delete(member)).length
    this.#deleteIfEmpty(key, zset.size)
    return removed
  }

  zscore(key: string, member: string): number | null {
    return this.#get(key, 'zset')?.score(member) ?? null
  }

  zcard(key: string): number {
    return this.#get(key, 'zset')?.size ?? 0
  }

  /** By rank, lowest score first. `rev` reverses the order (ZREVRANGE). */
  zrange(key: string, start: number, stop: number, options: { rev?: boolean } = {}): ZMember[] {
    const items = this.#get(key, 'zset')?.items() ?? []
    if (options.rev) items.reverse()
    return items.slice(...toSliceRange(items.length, start, stop))
  }

  /** By score, both ends inclusive. */
  zrangebyscore(key: string, min: number, max: number, limit = Infinity): ZMember[] {
    const items = this.#get(key, 'zset')?.items() ?? []
    return items.filter((item) => item.score >= min && item.score <= max).slice(0, limit)
  }

  zpopmin(key: string): ZMember[] {
    const zset = this.#get(key, 'zset')
    const first = zset?.items()[0]
    if (first === undefined) return []
    zset!.delete(first.member)
    this.#deleteIfEmpty(key, zset!.size)
    return [first]
  }

  // ── Streams ───────────────────────────────────────────────────────

  /**
   * `XADD key MAXLEN ~ maxLen * field value...`. Ids are `<ms>-<seq>`,
   * always increasing, so a reader can resume from the last id it saw.
   */
  xadd(key: string, fields: Record<string, string>, maxLen = Infinity): string {
    const stream = this.#getOrCreate(key, 'stream', () => ({ entries: [], lastMs: 0, lastSeq: -1 }))
    const now = Date.now()
    if (now > stream.lastMs) {
      stream.lastMs = now
      stream.lastSeq = 0
    } else {
      stream.lastSeq++
    }
    const id = `${stream.lastMs}-${stream.lastSeq}`
    stream.entries.push({ id, fields })
    if (stream.entries.length > maxLen) stream.entries.splice(0, stream.entries.length - maxLen)
    return id
  }

  /** Entries with an id greater than `lastId`. `$` means "only new ones". */
  xread(key: string, lastId: string): StreamEntry[] {
    const stream = this.#get(key, 'stream')
    if (stream === undefined || lastId === '$') return []
    return stream.entries.filter((entry) => compareStreamIds(entry.id, lastId) > 0)
  }

  /** The id of the newest entry, which is what `$` resolves to. */
  xlastId(key: string): string {
    const stream = this.#get(key, 'stream')
    return stream === undefined ? '0-0' : `${stream.lastMs}-${Math.max(stream.lastSeq, 0)}`
  }

  xrange(key: string): StreamEntry[] {
    return [...(this.#get(key, 'stream')?.entries ?? [])]
  }
}

export interface ZMember {
  readonly member: string
  readonly score: number
}

/**
 * Members ordered by score, then by member. Redis uses a skiplist plus a
 * hash table; a sorted array with binary search is enough to show the
 * behavior.
 */
class SortedSet {
  readonly #scores = new Map<string, number>()
  #sorted: ZMember[] = []

  get size(): number {
    return this.#scores.size
  }

  score(member: string): number | undefined {
    return this.#scores.get(member)
  }

  add(member: string, score: number): void {
    this.delete(member)
    this.#scores.set(member, score)
    let low = 0
    let high = this.#sorted.length
    while (low < high) {
      const mid = (low + high) >> 1
      if (compareMembers(this.#sorted[mid]!, { member, score }) < 0) low = mid + 1
      else high = mid
    }
    this.#sorted.splice(low, 0, { member, score })
  }

  delete(member: string): boolean {
    if (!this.#scores.delete(member)) return false
    this.#sorted = this.#sorted.filter((item) => item.member !== member)
    return true
  }

  items(): ZMember[] {
    return [...this.#sorted]
  }
}

function compareMembers(a: ZMember, b: ZMember): number {
  if (a.score !== b.score) return a.score - b.score
  return a.member < b.member ? -1 : a.member > b.member ? 1 : 0
}

function compareStreamIds(a: string, b: string): number {
  const [aMs, aSeq] = a.split('-').map(Number) as [number, number]
  const [bMs, bSeq] = b.split('-').map(Number) as [number, number]
  return aMs !== bMs ? aMs - bMs : aSeq - (bSeq ?? 0)
}

/** Redis ranges are inclusive and accept negative indexes from the end. */
function toSliceRange(length: number, start: number, stop: number): [number, number] {
  const from = start < 0 ? Math.max(length + start, 0) : start
  const to = stop < 0 ? length + stop : stop
  return [from, to + 1]
}
