// The key-value store: multi-version. Every write transaction gets the next
// revision, one number for the whole store, and nothing is overwritten: a put
// adds a version, a delete adds a tombstone. So any past revision can be
// read, and a watcher can be replayed every change since a revision.
//
//   revision 2: put foo=a     revision 3: put foo=b     revision 4: delete foo
//   range(foo, rev 2) → a     range(foo, rev 3) → b     range(foo) → nothing
//
// Two structures, as in etcd:
//   index    key → its revisions, in generations (a delete ends one)
//   backend  revision → the key-value written at it
// Compaction drops history older than a revision, keeping what is current.

import type { Lessor } from '../lease/lessor.ts'

export interface KeyValue {
  key: string
  value: string
  /** The revision of the put that created this key (since its last delete). */
  createRevision: number
  /** The revision of its last change. */
  modRevision: number
  /** How many puts since creation: 1 for a new key, reset by a delete. */
  version: number
  /** The lease the key is attached to, 0 for none. */
  lease: number
}

export interface Event {
  type: 'PUT' | 'DELETE'
  kv: KeyValue
}

/** A write transaction's sub-revisions order the changes inside it. */
interface Revision {
  main: number
  sub: number
}
const revKey = (r: Revision) => `${r.main}_${r.sub}`

export class ErrCompacted extends Error {
  constructor() {
    super('mvcc: required revision has been compacted')
  }
}
export class ErrFutureRev extends Error {
  constructor() {
    super('mvcc: required revision is a future revision')
  }
}

/**
 * All the revisions of one key. A generation runs from a creation to a
 * delete; the delete's tombstone is its last revision, and a new, empty
 * generation starts after it. The last generation is always the open one.
 */
class KeyIndex {
  generations: Revision[][] = [[]]

  put(rev: Revision): void {
    this.generations.at(-1)!.push(rev)
  }

  tombstone(rev: Revision): void {
    this.put(rev)
    this.generations.push([])
  }

  /** The revision holding the key's value at `atRev`, or null if it did not exist then. */
  get(atRev: number): Revision | null {
    for (let g = this.generations.length - 1; g >= 0; g--) {
      const revs = this.generations[g]!
      if (!revs.length || revs[0]!.main > atRev) continue
      const closed = g < this.generations.length - 1
      if (closed && revs.at(-1)!.main <= atRev) return null // deleted by then
      return revs.findLast((r) => r.main <= atRev)!
    }
    return null
  }

  /**
   * Forget revisions before `atRev`, except the one in effect at `atRev`.
   * Returns the revisions still needed.
   */
  compact(atRev: number): Revision[] {
    const last = this.generations.length - 1
    this.generations = this.generations
      .filter((revs, g) => g === last || revs.at(-1)!.main > atRev) // a generation deleted by atRev goes whole
      .map((revs) => revs.slice(Math.max(revs.findLastIndex((r) => r.main <= atRev), 0)))
    return this.generations.flat()
  }

  isEmpty(): boolean {
    return this.generations.length === 1 && !this.generations[0]!.length
  }
}

/** `end` semantics: none → one key; '\0' → every key from `key` on; else [key, end). */
export function inRange(k: string, key: string, end?: string): boolean {
  if (end === undefined || end === '') return k === key
  if (end === '\0') return k >= key
  return k >= key && k < end
}

/** The end of a prefix range: 'foo/' → 'foo0' (the last character, plus one). */
export function prefixEnd(prefix: string): string {
  if (!prefix) return '\0'
  return prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1)
}

export class KVStore {
  protected readonly index = new Map<string, KeyIndex>()
  /** revision → the key-value written at it (or the tombstone of a delete). */
  protected readonly backend = new Map<string, { rev: Revision; kv: KeyValue; tombstone: boolean }>()
  currentRev = 1 // revision 1 is the empty store, as in etcd
  compactMainRev = 0
  protected lessor: Lessor | null = null

  setLessor(lessor: Lessor): void {
    this.lessor = lessor
  }

  // ─── Reads ─────────────────────────────────────────────────────────────────

  range(key: string, opts: { end?: string; rev?: number; limit?: number } = {}): { kvs: KeyValue[]; count: number; rev: number } {
    const rev = opts.rev || this.currentRev
    if (rev > this.currentRev) throw new ErrFutureRev()
    if (rev < this.compactMainRev) throw new ErrCompacted()
    const kvs: KeyValue[] = []
    for (const k of [...this.index.keys()].filter((k) => inRange(k, key, opts.end)).sort()) {
      const found = this.index.get(k)!.get(rev)
      if (found) kvs.push(this.backend.get(revKey(found))!.kv)
    }
    return { kvs: opts.limit ? kvs.slice(0, opts.limit) : kvs, count: kvs.length, rev: this.currentRev }
  }

  // ─── Writes ────────────────────────────────────────────────────────────────

  /**
   * A write transaction: every change in it gets the same main revision, and
   * the store moves to that revision only at the end, if anything changed.
   * Reads inside it see its own writes.
   */
  write(): TxnWrite {
    return new TxnWrite(this)
  }

  /** @internal used by TxnWrite */
  putAt(rev: Revision, key: string, value: string, lease: number): KeyValue {
    let ki = this.index.get(key)
    const prevRev = ki?.get(rev.main)
    const prev = prevRev ? this.backend.get(revKey(prevRev))!.kv : null
    const kv: KeyValue = {
      key,
      value,
      createRevision: prev ? prev.createRevision : rev.main,
      modRevision: rev.main,
      version: prev ? prev.version + 1 : 1,
      lease,
    }
    if (!ki) this.index.set(key, (ki = new KeyIndex()))
    ki.put(rev)
    this.backend.set(revKey(rev), { rev, kv, tombstone: false })
    if (prev?.lease && prev.lease !== lease) this.lessor?.detach(prev.lease, key)
    if (lease) this.lessor?.attach(lease, key)
    return kv
  }

  /** @internal used by TxnWrite. Returns the deleted key-value and the tombstone. */
  deleteAt(rev: Revision, key: string): { prev: KeyValue; tombstone: KeyValue } | null {
    const ki = this.index.get(key)
    const prevRev = ki?.get(rev.main)
    if (!ki || !prevRev) return null
    const prev = this.backend.get(revKey(prevRev))!.kv
    ki.tombstone(rev)
    const tombstone = { key, value: '', createRevision: 0, modRevision: rev.main, version: 0, lease: 0 }
    this.backend.set(revKey(rev), { rev, kv: tombstone, tombstone: true })
    if (prev.lease) this.lessor?.detach(prev.lease, key)
    return { prev, tombstone }
  }

  /** @internal a write transaction ended: overridden by the watchable store. */
  committed(_rev: number, _events: Event[]): void {}

  // ─── History ───────────────────────────────────────────────────────────────

  compact(rev: number): void {
    if (rev <= this.compactMainRev) throw new ErrCompacted()
    if (rev > this.currentRev) throw new ErrFutureRev()
    const keep = new Set<string>()
    for (const [key, ki] of this.index) {
      for (const r of ki.compact(rev)) keep.add(revKey(r))
      if (ki.isEmpty()) this.index.delete(key)
    }
    for (const [k, entry] of this.backend) if (entry.rev.main < rev && !keep.has(k)) this.backend.delete(k)
    this.compactMainRev = rev
  }

  /** Every change with a revision in [from, currentRev], in order: what a watcher catches up on. */
  eventsSince(from: number): { rev: number; event: Event }[] {
    return [...this.backend.values()]
      .filter((e) => e.rev.main >= from)
      .sort((a, b) => a.rev.main - b.rev.main || a.rev.sub - b.rev.sub)
      .map((e) => ({ rev: e.rev.main, event: { type: e.tombstone ? 'DELETE' : 'PUT', kv: e.kv } as Event }))
  }

  // ─── Snapshots ─────────────────────────────────────────────────────────────

  snapshot(): string {
    return JSON.stringify({
      currentRev: this.currentRev,
      compactMainRev: this.compactMainRev,
      index: [...this.index].map(([k, ki]) => [k, ki.generations]),
      backend: [...this.backend.values()],
    })
  }

  restore(data: string): void {
    const state = JSON.parse(data)
    this.currentRev = state.currentRev
    this.compactMainRev = state.compactMainRev
    this.index.clear()
    for (const [k, generations] of state.index) {
      const ki = new KeyIndex()
      ki.generations = generations
      this.index.set(k, ki)
    }
    this.backend.clear()
    for (const entry of state.backend) this.backend.set(revKey(entry.rev), entry)
  }
}

export class TxnWrite {
  private readonly store: KVStore
  private readonly main: number
  private sub = 0
  readonly events: Event[] = []

  constructor(store: KVStore) {
    this.store = store
    this.main = store.currentRev + 1
  }

  range(key: string, opts: { end?: string; limit?: number } = {}) {
    // Our own writes are at `main`, not yet the store's current revision.
    const saved = this.store.currentRev
    if (this.events.length) this.store.currentRev = this.main
    try {
      return { ...this.store.range(key, opts), rev: saved }
    } finally {
      this.store.currentRev = saved
    }
  }

  put(key: string, value: string, lease = 0): { prevKv: KeyValue | null } {
    const prevKv = this.range(key).kvs[0] ?? null
    const kv = this.store.putAt({ main: this.main, sub: this.sub++ }, key, value, lease)
    this.events.push({ type: 'PUT', kv })
    return { prevKv }
  }

  deleteRange(key: string, end?: string): { deleted: number; prevKvs: KeyValue[] } {
    const prevKvs: KeyValue[] = []
    for (const { key: k } of this.range(key, { end }).kvs) {
      const deleted = this.store.deleteAt({ main: this.main, sub: this.sub++ }, k)
      if (deleted) {
        prevKvs.push(deleted.prev)
        this.events.push({ type: 'DELETE', kv: deleted.tombstone })
      }
    }
    return { deleted: prevKvs.length, prevKvs }
  }

  /** The revision after this transaction. */
  end(): number {
    if (this.events.length) {
      this.store.currentRev = this.main
      this.store.committed(this.main, this.events)
    }
    return this.store.currentRev
  }
}
