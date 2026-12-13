// Watch: every change to a key or a range, from a revision on, in order,
// with none missed. Because the store keeps history, a watcher can start in
// the past: it is first "unsynced", catches up from the history, and then is
// "synced" and gets each write transaction's events as it commits. A watcher
// that asks for history already compacted is told so, and canceled: it must
// read the current state and watch from there.

import { type Event, KVStore, inRange } from './kvstore.ts'

export interface WatchResponse {
  watchId: number
  events: Event[]
  /** The store's revision when this response was sent. */
  revision: number
  /** Set when the watcher asked for compacted history: it is canceled. */
  compactRevision?: number
  /** The watch ended: its member stopped. Watch again elsewhere, from where it was. */
  canceled?: boolean
}

interface Watcher {
  id: number
  key: string
  end?: string
  /** The next revision this watcher needs. */
  minRev: number
  send: (response: WatchResponse) => void
}

export class WatchableStore extends KVStore {
  private readonly synced = new Set<Watcher>()
  private nextWatchId = 1

  /** `startRev` 0: changes after now. In the past: replay from there first. */
  watch(key: string, opts: { end?: string; startRev?: number }, send: (response: WatchResponse) => void): number {
    const w: Watcher = { id: this.nextWatchId++, key, end: opts.end, minRev: opts.startRev || this.currentRev + 1, send }
    this.syncWatcher(w)
    return w.id
  }

  cancel(id: number): void {
    for (const w of this.synced) if (w.id === id) this.synced.delete(w)
  }

  /** Bring a watcher up to the current revision from history, then follow live. */
  private syncWatcher(w: Watcher): void {
    if (w.minRev <= this.currentRev) {
      if (w.minRev < this.compactMainRev) {
        w.send({ watchId: w.id, events: [], revision: this.currentRev, compactRevision: this.compactMainRev })
        return // not added: canceled
      }
      const events = this.eventsSince(w.minRev)
        .filter(({ event }) => inRange(event.kv.key, w.key, w.end))
        .map(({ event }) => event)
      if (events.length) w.send({ watchId: w.id, events, revision: this.currentRev })
      w.minRev = this.currentRev + 1
    }
    this.synced.add(w)
  }

  /** A write transaction committed: tell the synced watchers whose range it touched. */
  override committed(rev: number, events: Event[]): void {
    for (const w of this.synced) {
      const mine = events.filter((e) => inRange(e.kv.key, w.key, w.end))
      if (mine.length) w.send({ watchId: w.id, events: mine, revision: rev })
      w.minRev = rev + 1
    }
  }

  /**
   * The whole state was replaced by a snapshot from the leader: watchers may
   * have missed changes. Catch each one up again from where it was.
   */
  override restore(data: string): void {
    super.restore(data)
    const watchers = [...this.synced]
    this.synced.clear()
    for (const w of watchers) this.syncWatcher(w)
  }

  /** Watchers are tied to this member: they all end when it stops. */
  closeAll(): void {
    const watchers = [...this.synced]
    this.synced.clear()
    for (const w of watchers) w.send({ watchId: w.id, events: [], revision: this.currentRev, canceled: true })
  }
}
