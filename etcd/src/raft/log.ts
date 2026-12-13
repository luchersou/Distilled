// The Raft log as one node sees it: two parts, and two marks.
//
//   storage        entries already on disk
//   unstable       entries (or a snapshot) Raft has accepted but the
//                  application has not persisted yet: they go out in the
//                  next Ready, and move to storage when it is advanced
//
//   ─────────────────────────────────────────────────────────────────►
//   [snapshot] 1 2 3 4 5 6 │ 7 8 9            index
//              └ storage ──┘ └ unstable ┘
//                    ▲           ▲
//                 applied    committed
//
// committed: replicated on a majority, so never lost and never changed.
// applied:   handed to the application's state machine. applied ≤ committed.

import { type MemoryStorage } from './storage.ts'
import type { Entry, Snapshot } from './types.ts'

/** Entries not yet persisted, starting at `offset`. Like etcd's `unstable`. */
class Unstable {
  snapshot: Snapshot | null = null
  entries: Entry[] = []
  offset: number

  constructor(offset: number) {
    this.offset = offset
  }

  lastIndex(): number | null {
    if (this.entries.length) return this.offset + this.entries.length - 1
    return this.snapshot ? this.snapshot.index : null
  }

  term(index: number): number | null {
    if (index < this.offset) return this.snapshot?.index === index ? this.snapshot.term : null
    return this.entries[index - this.offset]?.term ?? null
  }

  /** New entries from a leader may overwrite the tail: a conflict means ours were never committed. */
  truncateAndAppend(ents: Entry[]): void {
    const after = ents[0]!.index
    if (after === this.offset + this.entries.length) {
      this.entries.push(...ents)
    } else if (after <= this.offset) {
      this.offset = after // replace everything unstable, and part of storage too
      this.entries = [...ents]
    } else {
      this.entries = [...this.entries.slice(0, after - this.offset), ...ents]
    }
  }

  stableTo(index: number, term: number): void {
    if (this.term(index) !== term || index < this.offset) return // overwritten since: still unstable
    this.entries = this.entries.slice(index + 1 - this.offset)
    this.offset = index + 1
  }

  restore(snapshot: Snapshot): void {
    this.offset = snapshot.index + 1
    this.entries = []
    this.snapshot = snapshot
  }
}

export class RaftLog {
  readonly storage: MemoryStorage
  readonly unstable: Unstable
  committed: number
  applied: number

  constructor(storage: MemoryStorage) {
    this.storage = storage
    this.unstable = new Unstable(storage.lastIndex() + 1)
    // Everything in the snapshot is committed and applied, by definition.
    this.committed = storage.firstIndex() - 1
    this.applied = storage.firstIndex() - 1
  }

  firstIndex(): number {
    return this.unstable.snapshot ? this.unstable.snapshot.index + 1 : this.storage.firstIndex()
  }
  lastIndex(): number {
    return this.unstable.lastIndex() ?? this.storage.lastIndex()
  }
  lastTerm(): number {
    return this.term(this.lastIndex())!
  }

  /** The term of an entry, or null if it is compacted away or does not exist. */
  term(index: number): number | null {
    if (index < this.firstIndex() - 1 || index > this.lastIndex()) return null
    const unstable = this.unstable.term(index)
    if (unstable !== null) return unstable
    try {
      return this.storage.term(index)
    } catch {
      return null
    }
  }

  matchTerm(index: number, term: number): boolean {
    return this.term(index) === term
  }

  /**
   * The election restriction: vote only for a candidate whose log is at least
   * as up to date as ours. Later last term wins; same term, longer log wins.
   * So a leader always holds every committed entry.
   */
  isUpToDate(lastIndex: number, term: number): boolean {
    return term > this.lastTerm() || (term === this.lastTerm() && lastIndex >= this.lastIndex())
  }

  /**
   * A follower receiving entries after (index, logTerm). The log matching
   * property: if our entry at `index` has that term, everything before it is
   * the same too. So: check one entry, then append, overwriting from the
   * first conflict. Returns the last new index, or null to reject.
   */
  maybeAppend(index: number, logTerm: number, committed: number, ents: Entry[]): number | null {
    if (!this.matchTerm(index, logTerm)) return null
    const lastNew = index + ents.length
    const conflict = ents.find((e) => !this.matchTerm(e.index, e.term))
    if (conflict) {
      if (conflict.index <= this.committed) {
        throw new Error(`entry ${conflict.index} conflicts with committed entry [committed(${this.committed})]`)
      }
      this.append(ents.slice(conflict.index - (index + 1)))
    }
    this.commitTo(Math.min(committed, lastNew))
    return lastNew
  }

  append(ents: Entry[]): number {
    if (ents.length) {
      if (ents[0]!.index - 1 < this.committed) throw new Error(`after(${ents[0]!.index - 1}) is out of range [committed(${this.committed})]`)
      this.unstable.truncateAndAppend(ents)
    }
    return this.lastIndex()
  }

  /** Entries in [lo, hi), from storage and from unstable. Throws if compacted. */
  slice(lo: number, hi: number): Entry[] {
    if (lo >= hi) return []
    const out: Entry[] = []
    if (lo < this.unstable.offset) out.push(...this.storage.entries(lo, Math.min(hi, this.unstable.offset)))
    if (hi > this.unstable.offset) {
      const from = Math.max(lo, this.unstable.offset)
      out.push(...this.unstable.entries.slice(from - this.unstable.offset, hi - this.unstable.offset))
    }
    return out
  }

  entriesFrom(index: number, maxCount = Infinity): Entry[] {
    return this.slice(index, Math.min(this.lastIndex() + 1, index + maxCount))
  }

  commitTo(index: number): void {
    if (index <= this.committed) return // never decreases
    if (index > this.lastIndex()) throw new Error(`commit(${index}) is out of range [lastIndex(${this.lastIndex()})]`)
    this.committed = index
  }

  /**
   * A leader commits an index replicated on a majority, but only if that
   * entry is from its own term (Raft paper, figure 8): an old-term entry on
   * a majority can still be overwritten. It becomes committed indirectly,
   * when an entry of the current term after it commits.
   */
  maybeCommit(index: number, term: number): boolean {
    if (index > this.committed && this.term(index) === term) {
      this.commitTo(index)
      return true
    }
    return false
  }

  appliedTo(index: number): void {
    if (index > this.committed) throw new Error(`applied(${index}) is out of range [committed(${this.committed})]`)
    this.applied = Math.max(this.applied, index)
  }

  /** Committed entries not applied yet: what the application runs next. */
  nextCommittedEnts(): Entry[] {
    const from = Math.max(this.applied + 1, this.firstIndex())
    return this.committed + 1 > from ? this.slice(from, this.committed + 1) : []
  }

  snapshot(): Snapshot {
    return this.unstable.snapshot ?? this.storage.snapshot()
  }

  /** A snapshot from the leader replaces the whole log. */
  restore(snapshot: Snapshot): void {
    this.committed = snapshot.index
    this.unstable.restore(snapshot)
  }
}
