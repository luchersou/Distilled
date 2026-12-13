// What Raft nodes say to each other, and what they keep. The names follow
// etcd's raftpb package. A node is a pure state machine: these messages are
// its only input and output, which is what makes it testable.

/** No node: no leader known, no vote cast. Node ids start at 1. */
export const None = 0

export type EntryType = 'normal' | 'conf-change'

export interface Entry {
  term: number
  index: number
  type: EntryType
  /** For the application: a request, a membership change, or nothing (a new leader's no-op). */
  data?: string
}

/** What must reach disk before a node answers anyone: it may never vote twice in a term. */
export interface HardState {
  term: number
  vote: number
  commit: number
}

export interface ConfState {
  voters: number[]
}

export interface Snapshot {
  index: number
  term: number
  confState: ConfState
  /** The application's state at `index`, opaque to Raft. */
  data: string
}

/** A membership change: one voter at a time, so any two majorities overlap. */
export interface ConfChange {
  type: 'add-node' | 'remove-node'
  nodeId: number
}

export type MessageType =
  // local: a node sends these to itself
  | 'MsgHup' //            time to campaign
  | 'MsgBeat' //           time to send heartbeats (leader)
  | 'MsgCheckQuorum' //    do I still hear from a majority? (leader)
  | 'MsgProp' //           a proposal: entries to append (forwarded to the leader)
  // elections
  | 'MsgPreVote'
  | 'MsgPreVoteResp'
  | 'MsgVote'
  | 'MsgVoteResp'
  // replication
  | 'MsgApp'
  | 'MsgAppResp'
  | 'MsgSnap'
  | 'MsgHeartbeat'
  | 'MsgHeartbeatResp'
  // linearizable reads
  | 'MsgReadIndex'
  | 'MsgReadIndexResp'

export interface Message {
  type: MessageType
  from: number
  to: number
  term: number
  /** MsgApp: the entry just before `entries` (index, logTerm). Votes: the candidate's last entry. */
  index: number
  logTerm: number
  entries: Entry[]
  commit: number
  reject: boolean
  /** MsgAppResp rejecting: the follower's last index, so the leader can jump back. */
  rejectHint: number
  snapshot?: Snapshot
  /** ReadIndex requests and the heartbeats that confirm them. */
  context?: string
}

/** A message with every field defaulted: only what matters needs to be written. */
export function message(fields: Partial<Message> & Pick<Message, 'type'>): Message {
  return {
    from: None,
    to: None,
    term: 0,
    index: 0,
    logTerm: 0,
    entries: [],
    commit: 0,
    reject: false,
    rejectHint: 0,
    ...fields,
  }
}

export type StateType = 'follower' | 'pre-candidate' | 'candidate' | 'leader'

/** A ReadIndex answer: reads for `requestCtx` may be served once `index` is applied. */
export interface ReadState {
  index: number
  requestCtx: string
}

export class ErrProposalDropped extends Error {
  constructor() {
    super('raft proposal dropped')
  }
}
