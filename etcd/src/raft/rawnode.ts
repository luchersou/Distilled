// RawNode: the interface between Raft and the application, as in etcd.
// The application drives it in a loop:
//
//   node.tick() / node.step(msg) / node.propose(data)     inputs
//   while (node.hasReady()) {
//     const rd = node.ready()
//     persist rd.hardState, rd.entries, rd.snapshot      (fsync!)
//     send rd.messages                                    only after persisting
//     apply rd.committedEntries                           to the state machine
//     node.advance(rd)
//   }
//
// The order matters. A follower that acknowledges entries before they reach
// its disk could lose them in a crash after the leader counted it in a
// majority: committed data, gone.

import { RaftLog } from './log.ts'
import { type Config, Raft } from './raft.ts'
import {
  type ConfChange,
  type ConfState,
  type Entry,
  ErrProposalDropped,
  type HardState,
  type Message,
  None,
  type ReadState,
  type Snapshot,
  type StateType,
  message,
} from './types.ts'

export interface SoftState {
  lead: number
  state: StateType
}

export interface Ready {
  /** Who leads, and our role: only when it changed. Not persisted. */
  softState?: SoftState
  /** Term, vote and commit: only when it changed. Persist before sending messages. */
  hardState?: HardState
  /** Entries to persist. */
  entries: Entry[]
  /** A snapshot from the leader, to persist and restore the state machine from. */
  snapshot?: Snapshot
  /** Entries to apply: committed, so they will never change. */
  committedEntries: Entry[]
  messages: Message[]
  readStates: ReadState[]
}

const LOCAL_ONLY = new Set(['MsgHup', 'MsgBeat', 'MsgCheckQuorum'])

export class RawNode {
  readonly raft: Raft
  private prevSoftState: SoftState
  private prevHardState: HardState

  constructor(config: Config) {
    this.raft = new Raft(config)
    this.prevSoftState = this.softState()
    this.prevHardState = this.raft.hardState()
  }

  /**
   * A brand-new cluster: the initial members are added through the log
   * itself, as committed conf-change entries. A restarted node rebuilds its
   * membership the same way, by applying them again from its disk.
   */
  bootstrap(peers: number[]): void {
    if (this.raft.raftLog.lastIndex() !== 0) throw new Error('can only bootstrap an empty node')
    this.raft.becomeFollower(1, None)
    const entries: Entry[] = peers.map((nodeId, i) => ({
      term: 1,
      index: i + 1,
      type: 'conf-change',
      data: JSON.stringify({ type: 'add-node', nodeId } satisfies ConfChange),
    }))
    this.raft.raftLog.append(entries)
    this.raft.raftLog.committed = entries.length
    for (const nodeId of peers) this.raft.applyConfChange({ type: 'add-node', nodeId })
  }

  tick(): void {
    this.raft.tick()
  }
  campaign(): void {
    this.raft.step(message({ type: 'MsgHup' }))
  }
  /** Throws ErrProposalDropped when no leader is known. */
  propose(data: string): void {
    this.raft.step(message({ type: 'MsgProp', from: this.raft.id, entries: [{ type: 'normal', data } as Entry] }))
  }
  proposeConfChange(cc: ConfChange): void {
    const entry = { type: 'conf-change', data: JSON.stringify(cc) } as Entry
    this.raft.step(message({ type: 'MsgProp', from: this.raft.id, entries: [entry] }))
  }
  /** A message from a peer. */
  step(m: Message): void {
    if (LOCAL_ONLY.has(m.type)) return
    try {
      this.raft.step(m)
    } catch (error) {
      // A proposal forwarded to us after we lost the leader: dropped, the
      // proposer's request times out. Only a local proposal reports it.
      if (!(error instanceof ErrProposalDropped)) throw error
    }
  }
  /** Ask for a linearizable read: answered by a ReadState carrying `ctx`. */
  readIndex(ctx: string): void {
    this.raft.step(message({ type: 'MsgReadIndex', context: ctx }))
  }
  applyConfChange(cc: ConfChange): ConfState {
    return this.raft.applyConfChange(cc)
  }

  private softState(): SoftState {
    return { lead: this.raft.lead, state: this.raft.state }
  }

  hasReady(): boolean {
    const log: RaftLog = this.raft.raftLog
    const soft = this.softState()
    const hard = this.raft.hardState()
    return (
      soft.lead !== this.prevSoftState.lead ||
      soft.state !== this.prevSoftState.state ||
      !sameHardState(hard, this.prevHardState) ||
      log.unstable.entries.length > 0 ||
      log.unstable.snapshot !== null ||
      log.nextCommittedEnts().length > 0 ||
      this.raft.msgs.length > 0 ||
      this.raft.readStates.length > 0
    )
  }

  ready(): Ready {
    const log = this.raft.raftLog
    const soft = this.softState()
    const hard = this.raft.hardState()
    const rd: Ready = {
      entries: [...log.unstable.entries],
      committedEntries: log.nextCommittedEnts(),
      messages: this.raft.msgs.splice(0),
      readStates: this.raft.readStates.splice(0),
    }
    if (soft.lead !== this.prevSoftState.lead || soft.state !== this.prevSoftState.state) rd.softState = soft
    if (!sameHardState(hard, this.prevHardState)) rd.hardState = hard
    if (log.unstable.snapshot) rd.snapshot = log.unstable.snapshot
    return rd
  }

  /** The application has persisted and applied this Ready. */
  advance(rd: Ready): void {
    const log = this.raft.raftLog
    if (rd.softState) this.prevSoftState = rd.softState
    if (rd.hardState) this.prevHardState = rd.hardState
    const last = rd.entries.at(-1)
    if (last) log.unstable.stableTo(last.index, last.term)
    if (rd.snapshot && log.unstable.snapshot?.index === rd.snapshot.index) {
      log.unstable.snapshot = null
      log.appliedTo(rd.snapshot.index)
    }
    const applied = rd.committedEntries.at(-1)
    if (applied) log.appliedTo(applied.index)
  }

  status() {
    const r = this.raft
    return {
      id: r.id,
      term: r.term,
      vote: r.vote,
      lead: r.lead,
      state: r.state,
      commit: r.raftLog.committed,
      applied: r.raftLog.applied,
      lastIndex: r.raftLog.lastIndex(),
      voters: [...r.trk.voters].sort((a, b) => a - b),
    }
  }
}

function sameHardState(a: HardState, b: HardState): boolean {
  return a.term === b.term && a.vote === b.vote && a.commit === b.commit
}
