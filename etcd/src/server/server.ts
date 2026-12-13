// EtcdServer: one member of the cluster. It wraps a RawNode and does what
// Raft leaves to the application, in etcd's order:
//
//   ┌──────────── process() ── while the node has a Ready ─────────────┐
//   │ 1. persist   snapshot file, then WAL (entries + hard state), fsync│
//   │ 2. storage   the in-memory copy Raft reads from                   │
//   │ 3. send      messages to peers (only now: what they say is on disk)│
//   │ 4. apply     committed entries → MVCC store, leases, membership   │
//   │              answer the proposal waiting for each one, if it is ours│
//   │ 5. reads     ReadIndex answers: serve reads once applied ≥ index  │
//   │ 6. advance   and maybe take a snapshot, compacting the Raft log   │
//   └────────────────────────────────────────────────────────────────────┘
//
// A write is a proposal: it waits until its entry comes back committed and
// applied. A linearizable read does not touch the log: it asks for a
// ReadIndex and waits until this member has applied that far.

import { Lessor } from '../lease/lessor.ts'
import { prefixEnd } from '../mvcc/kvstore.ts'
import { type WatchResponse, WatchableStore } from '../mvcc/watchable.ts'
import { RawNode, type Ready } from '../raft/rawnode.ts'
import { MemoryStorage } from '../raft/storage.ts'
import type { ConfChange, ConfState, Entry, Message } from '../raft/types.ts'
import type { Disk } from '../wal/disk.ts'
import { Snapshotter } from '../wal/snap.ts'
import { WAL } from '../wal/wal.ts'
import { type Request, type Response, applyRequest } from './apply.ts'

/** What a member gets from its surroundings: time, timers, the network. */
export interface Env {
  now(): number
  setTimer(ms: number, fn: () => void): () => void
  send(messages: Message[]): void
  random(): number
}

export interface ServerConfig {
  id: number
  disk: Disk
  env: Env
  /** Bootstrap a new cluster with these members. Omit when joining one, or restarting. */
  initialCluster?: number[]
  electionTick?: number
  heartbeatTick?: number
  /** Take a snapshot every this many applied entries. */
  snapshotCount?: number
  /** Entries kept in the log after a snapshot, for slow followers. */
  catchUpEntries?: number
  requestTimeoutMs?: number
  logger?: (line: string) => void
}

export class ErrTimeout extends Error {
  constructor() {
    super('etcdserver: request timed out')
  }
}
export class ErrNoLeader extends Error {
  constructor() {
    super('etcdserver: no leader')
  }
}
export class ErrStopped extends Error {
  constructor() {
    super('etcdserver: server stopped')
  }
}
export class ErrNotLeader extends Error {
  readonly leader: number
  constructor(leader: number) {
    super('etcdserver: not leader')
    this.leader = leader
  }
}

interface Wait {
  resolve: (value: any) => void
  reject: (error: Error) => void
  cancelTimer: () => void
}

export class EtcdServer {
  readonly id: number
  readonly node: RawNode
  readonly storage: MemoryStorage
  readonly kv = new WatchableStore()
  readonly lessor: Lessor
  private readonly wal: WAL
  private readonly snapshotter: Snapshotter
  private readonly env: Env
  private readonly config: Required<Pick<ServerConfig, 'snapshotCount' | 'catchUpEntries' | 'requestTimeoutMs'>>
  private readonly logger: (line: string) => void

  appliedIndex = 0
  snapshotIndex = 0
  confState: ConfState = { voters: [] }
  stopped = false
  private reqSeq = 0
  /** Proposals and ReadIndex requests from this member, waiting for an answer. */
  private readonly waits = new Map<string, Wait>()
  private readonly pendingReads: { index: number; ctx: string }[] = []
  private readonly revoking = new Set<number>()
  private readonly cancels = new Set<() => void>()

  constructor(config: ServerConfig) {
    this.id = config.id
    this.env = config.env
    this.logger = config.logger ?? (() => {})
    this.config = {
      snapshotCount: config.snapshotCount ?? 10_000,
      catchUpEntries: config.catchUpEntries ?? 5_000,
      requestTimeoutMs: config.requestTimeoutMs ?? 5_000,
    }
    this.lessor = new Lessor(() => this.env.now())
    this.kv.setLessor(this.lessor)
    this.lessor.setRangeDeleter((keys) => {
      const txn = this.kv.write()
      for (const key of keys) txn.deleteRange(key)
      txn.end()
    })
    this.snapshotter = new Snapshotter(config.disk)
    this.storage = new MemoryStorage()
    const raftConfig = {
      id: this.id,
      storage: this.storage,
      electionTick: config.electionTick ?? 10,
      heartbeatTick: config.heartbeatTick ?? 1,
      random: config.env.random,
      logger: this.logger,
    }

    if (WAL.exists(config.disk)) {
      // Restart: the snapshot, then the WAL after it, rebuild Raft's storage.
      // The state machine is restored from the snapshot; Raft then hands
      // back every committed entry after it, to be applied again.
      const snapshot = this.snapshotter.load()
      const { wal, contents } = WAL.open(config.disk, snapshot?.index ?? 0)
      this.wal = wal
      if (snapshot) {
        this.storage.applySnapshot(snapshot)
        this.restoreState(snapshot.data)
        this.confState = snapshot.confState
        this.appliedIndex = this.snapshotIndex = snapshot.index
      }
      this.storage.setHardState(contents.hardState)
      this.storage.append(contents.entries)
      this.node = new RawNode({ ...raftConfig, applied: this.appliedIndex })
      this.logger(`${this.id} restarted [term: ${contents.hardState.term}, commit: ${contents.hardState.commit}, snapshot: ${this.snapshotIndex}]`)
    } else {
      this.wal = WAL.create(config.disk, { memberId: this.id })
      this.node = new RawNode(raftConfig)
      if (config.initialCluster) this.node.bootstrap(config.initialCluster)
    }
    this.process()
  }

  // ─── The loop ──────────────────────────────────────────────────────────────

  tick(): void {
    if (this.stopped) return
    this.node.tick()
    // Only the leader's lessor keeps time: it proposes revoking what expired.
    for (const id of this.lessor.expiredLeases()) {
      if (this.revoking.has(id)) continue
      this.revoking.add(id)
      this.logger(`${this.id} lease ${id} expired, revoking`)
      this.propose({ type: 'lease-revoke', id }).catch(() => this.revoking.delete(id))
    }
    this.process()
  }

  /** A message from a peer. */
  receive(m: Message): void {
    if (this.stopped) return
    this.node.step(m)
    this.process()
  }

  process(): void {
    while (!this.stopped && this.node.hasReady()) {
      const rd = this.node.ready()
      if (rd.softState) this.onSoftState(rd)
      if (rd.snapshot) {
        this.snapshotter.save(rd.snapshot) // the file before the WAL record that refers to it
        this.wal.saveSnapshot(rd.snapshot)
      }
      this.wal.save(rd.hardState, rd.entries)
      if (rd.snapshot) this.storage.applySnapshot(rd.snapshot)
      if (rd.hardState) this.storage.setHardState(rd.hardState)
      this.storage.append(rd.entries)
      this.env.send(rd.messages)
      if (rd.snapshot) this.applySnapshot(rd.snapshot)
      for (const entry of rd.committedEntries) this.applyEntry(entry)
      for (const rs of rd.readStates) this.pendingReads.push({ index: rs.index, ctx: rs.requestCtx })
      this.serveReads()
      this.node.advance(rd)
      this.maybeTriggerSnapshot()
    }
  }

  private onSoftState(rd: Ready): void {
    const { state, lead } = rd.softState!
    if (state === 'leader' && !this.lessor.isPrimary()) this.lessor.promote()
    if (state !== 'leader' && this.lessor.isPrimary()) {
      this.lessor.demote()
      this.revoking.clear()
    }
    if (lead !== 0) this.logger(`${this.id} sees leader ${lead}`)
  }

  // ─── Applying ──────────────────────────────────────────────────────────────

  private applyEntry(entry: Entry): void {
    this.appliedIndex = entry.index
    if (!entry.data) return // a new leader's empty entry
    if (entry.type === 'conf-change') {
      const cc: ConfChange = JSON.parse(entry.data)
      this.confState = this.node.applyConfChange(cc)
      this.logger(`${this.id} applied conf change ${cc.type} ${cc.nodeId} → voters ${this.confState.voters.join(',')}`)
      if (cc.type === 'remove-node' && cc.nodeId === this.id) {
        this.stop() // removed from the cluster: this member's job is over
      }
      return
    }
    const { id, request } = JSON.parse(entry.data) as { id: string; request: Request }
    const wait = this.waits.get(id) // ours only if this member proposed it
    try {
      const response = applyRequest(request, this.kv, this.lessor)
      if (request.type === 'lease-revoke') this.revoking.delete(request.id)
      wait?.resolve(response)
    } catch (error) {
      wait?.reject(error as Error) // same error on every member: deterministic
    }
    this.waits.delete(id)
    wait?.cancelTimer()
  }

  private applySnapshot(snapshot: { index: number; data: string; confState: ConfState }): void {
    this.logger(`${this.id} applying snapshot at index ${snapshot.index}`)
    this.restoreState(snapshot.data)
    this.confState = snapshot.confState
    this.appliedIndex = this.snapshotIndex = snapshot.index
  }

  private restoreState(data: string): void {
    const state = JSON.parse(data)
    this.lessor.restore(state.leases)
    this.kv.restore(state.kv)
  }

  /** The Raft log cannot grow forever: snapshot the state, drop old entries. */
  private maybeTriggerSnapshot(): void {
    if (this.appliedIndex - this.snapshotIndex < this.config.snapshotCount) return
    const data = JSON.stringify({ kv: this.kv.snapshot(), leases: this.lessor.snapshot() })
    const snapshot = this.storage.createSnapshot(this.appliedIndex, this.confState, data)
    this.snapshotter.save(snapshot)
    this.wal.saveSnapshot(snapshot)
    this.snapshotIndex = this.appliedIndex
    // Keep some entries: a follower a little behind can catch up without a snapshot.
    const compactIndex = this.appliedIndex - this.config.catchUpEntries
    if (compactIndex > this.storage.firstIndex()) this.storage.compact(compactIndex)
    this.logger(`${this.id} saved snapshot at index ${snapshot.index}, log compacted to ${this.storage.firstIndex()}`)
  }

  // ─── Requests ──────────────────────────────────────────────────────────────

  private wait<T>(id: string): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const cancelTimer = this.env.setTimer(this.config.requestTimeoutMs, () => {
        this.waits.delete(id)
        reject(new ErrTimeout())
      })
      this.cancels.add(cancelTimer)
      this.waits.set(id, { resolve, reject, cancelTimer })
    })
  }

  /** Replicate a request through Raft; resolves when this member has applied it. */
  propose(request: Request): Promise<Response> {
    if (this.stopped) return Promise.reject(new ErrStopped())
    const id = `${this.id}:${++this.reqSeq}`
    const result = this.wait<Response>(id)
    try {
      this.node.propose(JSON.stringify({ id, request }))
    } catch {
      this.waits.get(id)?.cancelTimer()
      this.waits.delete(id)
      return Promise.reject(new ErrNoLeader()) // no leader known: the proposal was dropped
    }
    this.process()
    return result
  }

  /** Wait until this member has applied everything committed when the read began. */
  private linearizableReadNotify(): Promise<void> {
    if (this.stopped) return Promise.reject(new ErrStopped())
    const ctx = `${this.id}:read:${++this.reqSeq}`
    const result = this.wait<void>(ctx)
    this.node.readIndex(ctx)
    this.process()
    return result
  }

  private serveReads(): void {
    for (let i = 0; i < this.pendingReads.length; i++) {
      const { index, ctx } = this.pendingReads[i]!
      if (index > this.appliedIndex) continue
      this.pendingReads.splice(i--, 1)
      const wait = this.waits.get(ctx)
      this.waits.delete(ctx)
      wait?.cancelTimer()
      wait?.resolve(undefined)
    }
  }

  // ─── The API ───────────────────────────────────────────────────────────────

  put(key: string, value: string, opts: { lease?: number } = {}) {
    return this.propose({ type: 'put', key, value, lease: opts.lease })
  }

  delete(key: string, opts: { end?: string; prefix?: boolean } = {}) {
    return this.propose({ type: 'delete', key, end: opts.prefix ? prefixEnd(key) : opts.end })
  }

  /**
   * Linearizable by default: after a ReadIndex round trip. `serializable`
   * reads this member's state as it is: fast, available in a minority,
   * possibly stale.
   */
  async range(key: string, opts: { end?: string; prefix?: boolean; revision?: number; limit?: number; serializable?: boolean } = {}) {
    if (this.stopped) throw new ErrStopped()
    if (!opts.serializable) await this.linearizableReadNotify()
    const end = opts.prefix ? prefixEnd(key) : opts.end
    return this.kv.range(key, { end, rev: opts.revision, limit: opts.limit })
  }

  txn(compare: Extract<Request, { type: 'txn' }>['compare'], success: Extract<Request, { type: 'txn' }>['success'], failure: Extract<Request, { type: 'txn' }>['failure'] = []) {
    return this.propose({ type: 'txn', compare, success, failure })
  }

  compact(revision: number) {
    return this.propose({ type: 'compact', revision })
  }

  async leaseGrant(ttlSeconds: number): Promise<{ id: number; ttl: number }> {
    // The proposer picks the id, so every member applies the same one.
    const id = this.id * 1_000_000 + ++this.reqSeq
    return (await this.propose({ type: 'lease-grant', id, ttl: ttlSeconds })).lease!
  }

  leaseRevoke(id: number) {
    return this.propose({ type: 'lease-revoke', id })
  }

  /** Keep-alives are not replicated: only the leader can take them. */
  leaseKeepAlive(id: number): number {
    if (this.stopped) throw new ErrStopped()
    if (this.node.raft.state !== 'leader') throw new ErrNotLeader(this.node.raft.lead)
    return this.lessor.renew(id)
  }

  /** Only the leader knows how long a lease has left: followers never time them. */
  leaseTimeToLive(id: number) {
    if (this.stopped) throw new ErrStopped()
    if (this.node.raft.state !== 'leader') throw new ErrNotLeader(this.node.raft.lead)
    return this.lessor.timeToLive(id)
  }

  watch(key: string, opts: { end?: string; prefix?: boolean; startRevision?: number }, onResponse: (r: WatchResponse) => void): () => void {
    if (this.stopped) throw new ErrStopped()
    const end = opts.prefix ? prefixEnd(key) : opts.end
    const id = this.kv.watch(key, { end, startRev: opts.startRevision }, onResponse)
    return () => this.kv.cancel(id)
  }

  /** Membership changes go through the log too, one at a time. */
  async memberChange(cc: ConfChange): Promise<ConfState> {
    if (this.stopped) throw new ErrStopped()
    const before = this.appliedIndex
    try {
      this.node.proposeConfChange(cc)
    } catch {
      throw new ErrNoLeader()
    }
    this.process()
    // Wait until this member applies a conf state that reflects the change.
    const done = () => (cc.type === 'add-node') === this.confState.voters.includes(cc.nodeId)
    for (const start = this.env.now(); !done() || this.appliedIndex === before; ) {
      if (this.env.now() - start > this.config.requestTimeoutMs) throw new ErrTimeout()
      await new Promise<void>((resolve) => this.cancels.add(this.env.setTimer(10, resolve)))
    }
    return this.confState
  }

  status() {
    return { ...this.node.status(), appliedIndex: this.appliedIndex, snapshotIndex: this.snapshotIndex, revision: this.kv.currentRev }
  }

  /** Stop (a crash, or removal): pending requests fail, watches end. */
  stop(): void {
    if (this.stopped) return
    this.stopped = true
    for (const cancel of this.cancels) cancel()
    for (const wait of this.waits.values()) wait.reject(new ErrStopped())
    this.waits.clear()
    this.kv.closeAll()
  }
}
