// Stable storage, as Raft reads it: entries that reached disk, the hard
// state, the latest snapshot. Raft never writes here. The application does,
// after persisting each Ready (see rawnode.ts). Like etcd's MemoryStorage, it
// is a cache of the write-ahead log that the server rebuilds on restart.
//
// ents[0] is a dummy entry standing for the snapshot: its index and term are
// the last ones the snapshot covers, so term(firstIndex - 1) still works for
// the consistency check of the next append.

import type { ConfState, Entry, HardState, Snapshot } from './types.ts'

export class ErrCompacted extends Error {
  constructor() {
    super('requested index is unavailable due to compaction')
  }
}
export class ErrUnavailable extends Error {
  constructor() {
    super('requested entry at index is unavailable')
  }
}
export class ErrSnapOutOfDate extends Error {
  constructor() {
    super('requested index is older than the existing snapshot')
  }
}

export class MemoryStorage {
  hardState: HardState = { term: 0, vote: 0, commit: 0 }
  private snap: Snapshot = { index: 0, term: 0, confState: { voters: [] }, data: '' }
  private ents: Entry[] = [{ term: 0, index: 0, type: 'normal' }]

  initialState(): { hardState: HardState; confState: ConfState } {
    return { hardState: this.hardState, confState: this.snap.confState }
  }

  setHardState(hs: HardState): void {
    this.hardState = { ...hs }
  }

  private get offset(): number {
    return this.ents[0]!.index
  }
  firstIndex(): number {
    return this.offset + 1
  }
  lastIndex(): number {
    return this.offset + this.ents.length - 1
  }

  /** Entries in [lo, hi). */
  entries(lo: number, hi: number): Entry[] {
    if (lo <= this.offset) throw new ErrCompacted()
    if (hi > this.lastIndex() + 1) throw new ErrUnavailable()
    return this.ents.slice(lo - this.offset, hi - this.offset)
  }

  term(index: number): number {
    if (index < this.offset) throw new ErrCompacted()
    if (index - this.offset >= this.ents.length) throw new ErrUnavailable()
    return this.ents[index - this.offset]!.term
  }

  snapshot(): Snapshot {
    return this.snap
  }

  /** Replace everything with a snapshot received from the leader. */
  applySnapshot(snap: Snapshot): void {
    if (snap.index <= this.snap.index) throw new ErrSnapOutOfDate()
    this.snap = snap
    this.ents = [{ term: snap.term, index: snap.index, type: 'normal' }]
  }

  /** Record the application's own snapshot at `index` (it must be applied already). */
  createSnapshot(index: number, confState: ConfState, data: string): Snapshot {
    if (index <= this.snap.index) throw new ErrSnapOutOfDate()
    this.snap = { index, term: this.term(index), confState, data }
    return this.snap
  }

  /** Drop entries up to `compactIndex`: they live on in the snapshot. */
  compact(compactIndex: number): void {
    if (compactIndex <= this.offset) throw new ErrCompacted()
    if (compactIndex > this.lastIndex()) throw new ErrUnavailable()
    const i = compactIndex - this.offset
    this.ents = [{ term: this.ents[i]!.term, index: compactIndex, type: 'normal' }, ...this.ents.slice(i + 1)]
  }

  /** Append, replacing any entries the new ones conflict with. */
  append(entries: Entry[]): void {
    if (!entries.length) return
    const first = this.firstIndex()
    const last = entries[0]!.index + entries.length - 1
    if (last < first) return // all already compacted
    if (first > entries[0]!.index) entries = entries.slice(first - entries[0]!.index)
    const at = entries[0]!.index - this.offset
    if (at > this.ents.length) throw new Error(`missing log entry [last: ${this.lastIndex()}, append at: ${entries[0]!.index}]`)
    this.ents = [...this.ents.slice(0, at), ...entries]
  }
}
