// Raft, as a pure state machine: no clocks, no network, no disk. Its inputs
// are `tick()` and `step(message)`; its outputs are messages to send, entries
// to persist and committed entries to apply, collected by RawNode as a Ready.
// That is etcd's design, and why its Raft can be tested message by message.
//
//                  times out,                 receives votes
//                  starts election            from a majority
//   ┌──────────┐ ───────────► ┌───────────┐ ─────────────► ┌──────────┐
//   │ follower │              │ candidate │                │  leader  │
//   └──────────┘ ◄─────────── └───────────┘                └──────────┘
//        ▲      discovers a leader or a newer term              │
//        └──────────────────────────────────────────────────────┘
//                        discovers a newer term
//
// With pre-vote, a node first asks "would you vote for me?" without raising
// its term: a node cut off from the others cannot come back and depose a
// healthy leader just because it kept timing out on its own.

import { RaftLog } from './log.ts'
import type { MemoryStorage } from './storage.ts'
import { Progress, ProgressTracker } from './tracker.ts'
import {
  type ConfChange,
  type ConfState,
  type Entry,
  ErrProposalDropped,
  type HardState,
  type Message,
  type MessageType,
  None,
  type ReadState,
  type Snapshot,
  type StateType,
  message,
} from './types.ts'

export interface Config {
  id: number
  storage: MemoryStorage
  /** Ticks without hearing from a leader before campaigning (randomized up to twice this). */
  electionTick?: number
  /** Ticks between a leader's heartbeats. */
  heartbeatTick?: number
  preVote?: boolean
  /** A leader that does not hear from a majority for an election timeout steps down. */
  checkQuorum?: boolean
  maxEntriesPerMsg?: number
  /** Entries the application has already applied (from its snapshot), on restart. */
  applied?: number
  random?: () => number
  logger?: (line: string) => void
}

/**
 * Linearizable reads without writing to the log (Raft thesis §6.4). The
 * leader notes its commit index, and confirms with a round of heartbeats
 * that it is still the leader. Then any read served once that index is
 * applied sees every write that completed before the read started.
 */
class ReadOnly {
  private readonly pending = new Map<string, { index: number; req: Message; acks: Set<number> }>()
  private queue: string[] = []

  addRequest(index: number, req: Message): void {
    if (this.pending.has(req.context!)) return
    this.pending.set(req.context!, { index, req, acks: new Set() })
    this.queue.push(req.context!)
  }
  /** Returns how many nodes have confirmed leadership for this request. */
  recvAck(id: number, ctx: string): number {
    const status = this.pending.get(ctx)
    if (!status) return 0
    status.acks.add(id)
    return status.acks.size
  }
  /** A confirmed request confirms every request queued before it too. */
  advance(ctx: string): { index: number; req: Message }[] {
    const at = this.queue.indexOf(ctx)
    if (at === -1) return []
    const done = this.queue.splice(0, at + 1).map((c) => this.pending.get(c)!)
    for (const s of done) this.pending.delete(s.req.context!)
    return done
  }
  lastPendingRequestCtx(): string | undefined {
    return this.queue.at(-1)
  }
}

export class Raft {
  readonly id: number
  term = 0
  vote = None
  lead = None
  state: StateType = 'follower'
  readonly raftLog: RaftLog
  readonly trk = new ProgressTracker()
  /** Outbox: taken by RawNode.ready(). */
  msgs: Message[] = []
  readStates: ReadState[] = []

  readonly electionTimeout: number
  readonly heartbeatTimeout: number
  readonly preVote: boolean
  readonly checkQuorum: boolean
  private readonly maxEntriesPerMsg: number
  private readonly random: () => number
  private readonly logger: (line: string) => void

  electionElapsed = 0
  private heartbeatElapsed = 0
  private randomizedElectionTimeout = 0
  /** Only one membership change may be in flight: the index of the latest one. */
  private pendingConfIndex = 0
  private readOnly = new ReadOnly()
  private pendingReadIndexMessages: Message[] = []

  constructor(config: Config) {
    this.id = config.id
    this.electionTimeout = config.electionTick ?? 10
    this.heartbeatTimeout = config.heartbeatTick ?? 1
    this.preVote = config.preVote ?? true
    this.checkQuorum = config.checkQuorum ?? true
    this.maxEntriesPerMsg = config.maxEntriesPerMsg ?? 64
    this.random = config.random ?? Math.random
    this.logger = config.logger ?? (() => {})
    this.raftLog = new RaftLog(config.storage)

    const { hardState, confState } = config.storage.initialState()
    for (const id of confState.voters) this.trk.voters.add(id)
    if (hardState.term || hardState.vote || hardState.commit) this.loadState(hardState)
    if (config.applied) this.raftLog.appliedTo(config.applied)
    this.becomeFollower(this.term, None)
  }

  private loadState(hs: HardState): void {
    if (hs.commit < this.raftLog.committed || hs.commit > this.raftLog.lastIndex()) {
      throw new Error(`${this.id} state.commit ${hs.commit} is out of range [${this.raftLog.committed}, ${this.raftLog.lastIndex()}]`)
    }
    this.raftLog.committed = hs.commit
    this.term = hs.term
    this.vote = hs.vote
  }

  hardState(): HardState {
    return { term: this.term, vote: this.vote, commit: this.raftLog.committed }
  }

  /** May this node campaign? Only voters may. */
  promotable(): boolean {
    return this.trk.voters.has(this.id)
  }

  // ─── Sending ───────────────────────────────────────────────────────────────

  private send(m: Message): void {
    m.from = this.id
    const isVote = /^Msg(Pre)?Vote(Resp)?$/.test(m.type)
    if (isVote && !m.term) throw new Error(`term should be set when sending ${m.type}`)
    // A proposal or a read forwarded to the leader carries no term: it is
    // treated as local there, valid whatever term the sender is in.
    if (!isVote && m.type !== 'MsgProp' && m.type !== 'MsgReadIndex') m.term = this.term
    this.msgs.push(m)
  }

  /** Send entries from `next`, or a snapshot if they are compacted away. */
  private sendAppend(to: number, sendIfEmpty = true): void {
    const pr = this.trk.progress.get(to)
    if (!pr || pr.isPaused()) return
    const prevIndex = pr.next - 1
    const prevTerm = this.raftLog.term(prevIndex)
    let entries: Entry[] | null = null
    if (prevTerm !== null) {
      try {
        entries = this.raftLog.entriesFrom(pr.next, this.maxEntriesPerMsg)
      } catch {
        entries = null
      }
    }
    if (prevTerm === null || entries === null) {
      const snapshot = this.raftLog.snapshot()
      pr.becomeSnapshot(snapshot.index)
      this.logger(`${this.id} sends snapshot at index ${snapshot.index} to ${to} (entries ≥ ${pr.next} are compacted)`)
      this.send(message({ type: 'MsgSnap', to, snapshot }))
      return
    }
    if (!entries.length && !sendIfEmpty) return
    this.send(message({ type: 'MsgApp', to, index: prevIndex, logTerm: prevTerm, entries, commit: this.raftLog.committed }))
    if (pr.state === 'replicate' && entries.length) pr.next = entries.at(-1)!.index + 1 // optimistic
    else if (pr.state === 'probe') pr.probeSent = true
  }

  private bcastAppend(): void {
    for (const id of this.trk.voters) if (id !== this.id) this.sendAppend(id)
  }

  private bcastHeartbeat(ctx = this.readOnly.lastPendingRequestCtx()): void {
    for (const id of this.trk.voters) {
      if (id === this.id) continue
      // Never tell a follower to commit past what it is known to have.
      const commit = Math.min(this.trk.progress.get(id)!.match, this.raftLog.committed)
      this.send(message({ type: 'MsgHeartbeat', to: id, commit, context: ctx }))
    }
  }

  // ─── State transitions ─────────────────────────────────────────────────────

  private reset(term: number): void {
    if (this.term !== term) {
      this.term = term
      this.vote = None
    }
    this.lead = None
    this.electionElapsed = 0
    this.heartbeatElapsed = 0
    // Randomized, so that nodes rarely time out together and split the vote.
    this.randomizedElectionTimeout = this.electionTimeout + Math.floor(this.random() * this.electionTimeout)
    this.trk.votes.clear()
    this.trk.progress.clear()
    for (const id of this.trk.voters) {
      const pr = new Progress(this.raftLog.lastIndex() + 1)
      if (id === this.id) pr.match = this.raftLog.lastIndex()
      this.trk.progress.set(id, pr)
    }
    this.pendingConfIndex = 0
    this.readOnly = new ReadOnly()
    this.pendingReadIndexMessages = []
  }

  becomeFollower(term: number, lead: number): void {
    this.reset(term)
    this.lead = lead
    this.state = 'follower'
    if (term > 0) this.logger(`${this.id} became follower at term ${term}`)
  }

  private becomePreCandidate(): void {
    // No reset: a pre-candidate keeps its term and its vote.
    this.trk.votes.clear()
    this.lead = None
    this.state = 'pre-candidate'
    this.logger(`${this.id} became pre-candidate at term ${this.term}`)
  }

  private becomeCandidate(): void {
    this.reset(this.term + 1)
    this.vote = this.id
    this.state = 'candidate'
    this.logger(`${this.id} became candidate at term ${this.term}`)
  }

  private becomeLeader(): void {
    this.reset(this.term)
    this.lead = this.id
    this.state = 'leader'
    this.trk.progress.get(this.id)!.becomeReplicate()
    // Conf changes in the log may not be applied yet: allow none until they are.
    this.pendingConfIndex = this.raftLog.lastIndex()
    // An empty entry of the new term. Committing it commits everything before
    // it (figure 8), and tells the leader what is committed (for ReadIndex).
    this.appendEntry([{ type: 'normal' } as Entry])
    this.logger(`${this.id} became leader at term ${this.term}`)
  }

  // ─── Time ──────────────────────────────────────────────────────────────────

  tick(): void {
    if (this.state === 'leader') {
      this.heartbeatElapsed++
      this.electionElapsed++
      if (this.electionElapsed >= this.electionTimeout) {
        this.electionElapsed = 0
        if (this.checkQuorum) this.step(message({ type: 'MsgCheckQuorum', from: this.id }))
      }
      if (this.state === 'leader' && this.heartbeatElapsed >= this.heartbeatTimeout) {
        this.heartbeatElapsed = 0
        this.step(message({ type: 'MsgBeat', from: this.id }))
      }
    } else {
      this.electionElapsed++
      if (this.promotable() && this.electionElapsed >= this.randomizedElectionTimeout) {
        this.electionElapsed = 0
        this.step(message({ type: 'MsgHup', from: this.id }))
      }
    }
  }

  // ─── Elections ─────────────────────────────────────────────────────────────

  private hup(): void {
    if (this.state === 'leader' || !this.promotable()) return
    // A membership change committed but not applied: the voters may be about to change.
    if (this.raftLog.nextCommittedEnts().some((e) => e.type === 'conf-change')) return
    this.campaign(this.preVote ? 'pre-election' : 'election')
  }

  campaign(kind: 'pre-election' | 'election'): void {
    let term: number
    let type: MessageType
    if (kind === 'pre-election') {
      this.becomePreCandidate()
      type = 'MsgPreVote'
      term = this.term + 1 // the term it would campaign for; its own does not change
    } else {
      this.becomeCandidate()
      type = 'MsgVote'
      term = this.term
    }
    if (this.poll(this.id, true) === 'won') {
      // A single voter: no one else to ask.
      if (kind === 'pre-election') this.campaign('election')
      else this.becomeLeader()
      return
    }
    for (const id of this.trk.voters) {
      if (id === this.id) continue
      this.send(message({ type, to: id, term, index: this.raftLog.lastIndex(), logTerm: this.raftLog.lastTerm() }))
    }
  }

  private poll(id: number, granted: boolean) {
    this.trk.recordVote(id, granted)
    return this.trk.tallyVotes().result
  }

  // ─── Messages ──────────────────────────────────────────────────────────────

  step(m: Message): void {
    // Terms first: they order everything in Raft.
    if (m.term === 0) {
      // local message
    } else if (m.term > this.term) {
      if ((m.type === 'MsgVote' || m.type === 'MsgPreVote') && this.checkQuorum) {
        // We heard from a leader less than an election timeout ago: it is
        // alive, so this candidate is disruptive (it was partitioned, or it
        // is being removed). Ignore it, without even adopting its term.
        if (this.lead !== None && this.electionElapsed < this.electionTimeout) return
      }
      if (m.type === 'MsgPreVote' || (m.type === 'MsgPreVoteResp' && !m.reject)) {
        // A pre-vote changes no term: neither ours on asking, nor on winning one.
      } else {
        const fromLeader = m.type === 'MsgApp' || m.type === 'MsgHeartbeat' || m.type === 'MsgSnap'
        this.becomeFollower(m.term, fromLeader ? m.from : None)
      }
    } else if (m.term < this.term) {
      if ((this.checkQuorum || this.preVote) && (m.type === 'MsgHeartbeat' || m.type === 'MsgApp')) {
        // A stale leader: tell it about the newer term, so that it steps down.
        this.send(message({ type: 'MsgAppResp', to: m.from }))
      } else if (m.type === 'MsgPreVote') {
        this.send(message({ type: 'MsgPreVoteResp', to: m.from, term: this.term, reject: true }))
      }
      return
    }

    switch (m.type) {
      case 'MsgHup':
        return this.hup()
      case 'MsgVote':
      case 'MsgPreVote': {
        // One vote per term; a pre-vote for a later term commits to nothing.
        const canVote =
          this.vote === m.from ||
          (this.vote === None && this.lead === None) ||
          (m.type === 'MsgPreVote' && m.term > this.term)
        const respType = m.type === 'MsgVote' ? 'MsgVoteResp' : 'MsgPreVoteResp'
        if (canVote && this.raftLog.isUpToDate(m.index, m.logTerm)) {
          this.send(message({ type: respType, to: m.from, term: m.term }))
          if (m.type === 'MsgVote') {
            this.electionElapsed = 0
            this.vote = m.from
          }
        } else {
          this.send(message({ type: respType, to: m.from, term: this.term, reject: true }))
        }
        return
      }
    }

    if (this.state === 'leader') this.stepLeader(m)
    else if (this.state === 'follower') this.stepFollower(m)
    else this.stepCandidate(m)
  }

  private stepLeader(m: Message): void {
    switch (m.type) {
      case 'MsgBeat':
        return this.bcastHeartbeat()
      case 'MsgCheckQuorum':
        if (!this.trk.quorumActive(this.id)) {
          this.logger(`${this.id} stepped down to follower since quorum is not active`)
          this.becomeFollower(this.term, None)
        }
        for (const [id, pr] of this.trk.progress) if (id !== this.id) pr.recentActive = false
        return
      case 'MsgProp': {
        if (!this.trk.voters.has(this.id)) throw new ErrProposalDropped() // removed from the cluster
        const entries = m.entries.map((e, i) => {
          if (e.type !== 'conf-change') return e
          if (this.pendingConfIndex > this.raftLog.applied) {
            this.logger(`${this.id} ignores a conf change while one is pending`)
            return { type: 'normal' } as Entry
          }
          this.pendingConfIndex = this.raftLog.lastIndex() + i + 1
          return e
        })
        this.appendEntry(entries)
        return this.bcastAppend()
      }
      case 'MsgReadIndex':
        if (this.trk.voters.size === 1) return this.respondToReadIndex(m, this.raftLog.committed)
        // Our commit index is only known to be current once an entry of our
        // own term is committed. Until then, hold reads.
        if (!this.committedEntryInCurrentTerm()) return void this.pendingReadIndexMessages.push(m)
        return this.handleReadIndex(m)
    }

    const pr = this.trk.progress.get(m.from)
    if (!pr) return
    switch (m.type) {
      case 'MsgAppResp':
        pr.recentActive = true
        if (m.reject) {
          if (pr.maybeDecrTo(m.index, m.rejectHint)) {
            if (pr.state === 'replicate') pr.becomeProbe()
            this.sendAppend(m.from)
          }
        } else if (pr.maybeUpdate(m.index)) {
          if (pr.state === 'probe') pr.becomeReplicate()
          else if (pr.state === 'snapshot' && pr.match >= pr.pendingSnapshot) pr.becomeProbe()
          if (this.maybeCommit()) {
            this.releasePendingReadIndexMessages()
            this.bcastAppend() // carries the new commit index
          } else {
            this.sendAppend(m.from, false)
          }
        }
        return
      case 'MsgHeartbeatResp':
        pr.recentActive = true
        pr.probeSent = false
        if (pr.match < this.raftLog.lastIndex()) this.sendAppend(m.from)
        if (m.context && this.readOnly.recvAck(m.from, m.context) >= this.trk.quorum()) {
          for (const { index, req } of this.readOnly.advance(m.context)) this.respondToReadIndex(req, index)
        }
        return
    }
  }

  private stepCandidate(m: Message): void {
    const myVoteResp = this.state === 'pre-candidate' ? 'MsgPreVoteResp' : 'MsgVoteResp'
    switch (m.type) {
      case 'MsgProp':
        throw new ErrProposalDropped() // no leader to give it to
      case 'MsgApp':
        this.becomeFollower(m.term, m.from) // someone else won this term
        return this.handleAppendEntries(m)
      case 'MsgHeartbeat':
        this.becomeFollower(m.term, m.from)
        return this.handleHeartbeat(m)
      case 'MsgSnap':
        this.becomeFollower(m.term, m.from)
        return this.handleSnapshot(m)
      case myVoteResp: {
        const result = this.poll(m.from, !m.reject)
        if (result === 'won') {
          if (this.state === 'pre-candidate') {
            this.campaign('election')
          } else {
            this.becomeLeader()
            this.bcastAppend()
          }
        } else if (result === 'lost') {
          this.becomeFollower(this.term, None)
        }
        return
      }
    }
  }

  private stepFollower(m: Message): void {
    switch (m.type) {
      case 'MsgProp':
        if (this.lead === None) throw new ErrProposalDropped()
        m.to = this.lead
        return this.send(m) // forwarded: only the leader appends
      case 'MsgApp':
        this.electionElapsed = 0
        this.lead = m.from
        return this.handleAppendEntries(m)
      case 'MsgHeartbeat':
        this.electionElapsed = 0
        this.lead = m.from
        return this.handleHeartbeat(m)
      case 'MsgSnap':
        this.electionElapsed = 0
        this.lead = m.from
        return this.handleSnapshot(m)
      case 'MsgReadIndex':
        if (this.lead === None) return // dropped: the caller times out and retries
        m.to = this.lead
        return this.send(m)
      case 'MsgReadIndexResp':
        this.readStates.push({ index: m.index, requestCtx: m.context! })
        return
    }
  }

  // ─── Replication ───────────────────────────────────────────────────────────

  private appendEntry(entries: Entry[]): void {
    const last = this.raftLog.lastIndex()
    entries = entries.map((e, i) => ({ ...e, term: this.term, index: last + 1 + i }))
    this.raftLog.append(entries)
    this.trk.progress.get(this.id)!.maybeUpdate(this.raftLog.lastIndex())
    this.maybeCommit() // a single node commits at once
  }

  private maybeCommit(): boolean {
    return this.raftLog.maybeCommit(this.trk.committed(), this.term)
  }

  private handleAppendEntries(m: Message): void {
    if (m.index < this.raftLog.committed) {
      // Old news: we already have and committed all of this.
      return this.send(message({ type: 'MsgAppResp', to: m.from, index: this.raftLog.committed }))
    }
    const lastNew = this.raftLog.maybeAppend(m.index, m.logTerm, m.commit, m.entries)
    if (lastNew !== null) {
      this.send(message({ type: 'MsgAppResp', to: m.from, index: lastNew }))
    } else {
      // Our log does not have (m.index, m.logTerm): the leader must go back.
      this.logger(`${this.id} rejects MsgApp [logterm: ${m.logTerm}, index: ${m.index}] from ${m.from}`)
      this.send(message({ type: 'MsgAppResp', to: m.from, index: m.index, reject: true, rejectHint: this.raftLog.lastIndex() }))
    }
  }

  private handleHeartbeat(m: Message): void {
    this.raftLog.commitTo(Math.min(m.commit, this.raftLog.lastIndex()))
    this.send(message({ type: 'MsgHeartbeatResp', to: m.from, context: m.context }))
  }

  private handleSnapshot(m: Message): void {
    const snapshot = m.snapshot!
    if (this.restore(snapshot)) {
      this.logger(`${this.id} restored snapshot [index: ${snapshot.index}, term: ${snapshot.term}]`)
      this.send(message({ type: 'MsgAppResp', to: m.from, index: this.raftLog.lastIndex() }))
    } else {
      this.send(message({ type: 'MsgAppResp', to: m.from, index: this.raftLog.committed }))
    }
  }

  private restore(snapshot: Snapshot): boolean {
    if (snapshot.index <= this.raftLog.committed) return false
    if (this.raftLog.matchTerm(snapshot.index, snapshot.term)) {
      // We already have that entry: just commit up to it.
      this.raftLog.commitTo(snapshot.index)
      return false
    }
    this.raftLog.restore(snapshot)
    this.trk.voters = new Set(snapshot.confState.voters)
    for (const id of this.trk.voters) {
      if (!this.trk.progress.has(id)) this.trk.progress.set(id, new Progress(this.raftLog.lastIndex() + 1))
    }
    return true
  }

  // ─── Reads ─────────────────────────────────────────────────────────────────

  private committedEntryInCurrentTerm(): boolean {
    return this.raftLog.term(this.raftLog.committed) === this.term
  }

  private handleReadIndex(m: Message): void {
    this.readOnly.addRequest(this.raftLog.committed, m)
    this.readOnly.recvAck(this.id, m.context!)
    this.bcastHeartbeat(m.context)
  }

  private releasePendingReadIndexMessages(): void {
    if (!this.committedEntryInCurrentTerm()) return
    for (const m of this.pendingReadIndexMessages.splice(0)) this.handleReadIndex(m)
  }

  private respondToReadIndex(req: Message, index: number): void {
    if (req.from === None || req.from === this.id) {
      this.readStates.push({ index, requestCtx: req.context! })
    } else {
      this.send(message({ type: 'MsgReadIndexResp', to: req.from, index, context: req.context }))
    }
  }

  // ─── Membership ────────────────────────────────────────────────────────────

  /** Called by the application when it applies a committed conf-change entry. */
  applyConfChange(cc: ConfChange): ConfState {
    if (cc.type === 'add-node') {
      this.trk.voters.add(cc.nodeId)
      if (!this.trk.progress.has(cc.nodeId)) this.trk.progress.set(cc.nodeId, new Progress(this.raftLog.lastIndex() + 1))
    } else {
      this.trk.voters.delete(cc.nodeId)
      this.trk.progress.delete(cc.nodeId)
    }
    if (this.state === 'leader') {
      if (!this.trk.voters.has(this.id)) {
        this.becomeFollower(this.term, None) // removed: stop leading
      } else if (this.maybeCommit()) {
        this.bcastAppend() // the quorum changed: something may commit now
      }
    }
    return { voters: [...this.trk.voters].sort((a, b) => a - b) }
  }
}
