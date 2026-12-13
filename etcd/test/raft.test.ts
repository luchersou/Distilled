// Raft on its own, as a pure state machine: a few RawNodes and a network
// that delivers messages at once, in order, unless told to drop them.

import { describe, expect, it } from 'vitest'
import { RaftLog } from '../src/raft/log.ts'
import { RawNode } from '../src/raft/rawnode.ts'
import { MemoryStorage } from '../src/raft/storage.ts'
import { type ConfChange, type Entry, ErrProposalDropped, type Message, type ReadState, message } from '../src/raft/types.ts'
import { mulberry32 } from '../src/sim/scheduler.ts'

interface Peer {
  node: RawNode
  storage: MemoryStorage
  applied: string[]
  readStates: ReadState[]
}

class Net {
  readonly peers = new Map<number, Peer>()
  private readonly cut = new Set<string>()
  private readonly random = mulberry32(42)

  constructor(size: number) {
    const ids = Array.from({ length: size }, (_, i) => i + 1)
    for (const id of ids) this.add(id).node.bootstrap(ids)
    this.settle() // apply the bootstrap entries: a node with unapplied conf changes will not campaign
  }

  add(id: number): Peer {
    const storage = new MemoryStorage()
    const peer: Peer = { node: new RawNode({ id, storage, random: this.random }), storage, applied: [], readStates: [] }
    this.peers.set(id, peer)
    return peer
  }

  get(id: number): Peer {
    return this.peers.get(id)!
  }

  raft(id: number) {
    return this.get(id).node.raft
  }

  isolate(id: number): void {
    for (const other of this.peers.keys()) {
      if (other === id) continue
      this.cut.add(`${id}→${other}`)
      this.cut.add(`${other}→${id}`)
    }
  }

  heal(): void {
    this.cut.clear()
  }

  /** Handle every Ready, deliver every message, until nothing moves. */
  settle(): void {
    for (let rounds = 0; rounds < 1000; rounds++) {
      const inFlight: Message[] = []
      for (const peer of this.peers.values()) {
        while (peer.node.hasReady()) {
          const rd = peer.node.ready()
          if (rd.snapshot) peer.storage.applySnapshot(rd.snapshot)
          if (rd.hardState) peer.storage.setHardState(rd.hardState)
          peer.storage.append(rd.entries)
          inFlight.push(...rd.messages)
          for (const e of rd.committedEntries) this.apply(peer, e)
          peer.readStates.push(...rd.readStates)
          peer.node.advance(rd)
        }
      }
      if (inFlight.length === 0) return
      for (const m of inFlight) {
        if (this.cut.has(`${m.from}→${m.to}`)) continue
        this.peers.get(m.to)?.node.step(m)
      }
    }
    throw new Error('did not settle')
  }

  private apply(peer: Peer, e: Entry): void {
    if (e.type === 'conf-change') peer.node.applyConfChange(JSON.parse(e.data!) as ConfChange)
    else if (e.data) peer.applied.push(e.data)
  }

  campaign(id: number): void {
    this.get(id).node.campaign()
    this.settle()
  }

  propose(id: number, data: string): void {
    this.get(id).node.propose(data)
    this.settle()
  }

  tick(id: number, times: number): void {
    for (let i = 0; i < times; i++) {
      this.get(id).node.tick()
      this.settle()
    }
  }

  tickAll(times: number): void {
    for (let i = 0; i < times; i++) {
      for (const peer of this.peers.values()) peer.node.tick()
      this.settle()
    }
  }

  leaders(): number[] {
    return [...this.peers.entries()].filter(([, p]) => p.node.raft.state === 'leader').map(([id]) => id)
  }

  log(id: number): string[] {
    const log = this.raft(id).raftLog
    return log.slice(log.firstIndex(), log.lastIndex() + 1).map((e) => `${e.term}:${e.data ?? ''}`)
  }
}

describe('elections', () => {
  it('a campaign wins a majority: pre-vote first, then a real vote at the next term', () => {
    const net = new Net(3)
    net.campaign(1)
    expect(net.raft(1).state).toBe('leader')
    expect(net.raft(1).term).toBe(2)
    expect(net.raft(2).lead).toBe(1)
    expect(net.raft(3).lead).toBe(1)
  })

  it('elects someone on its own, from ticks alone', () => {
    const net = new Net(5)
    net.tickAll(30)
    expect(net.leaders()).toHaveLength(1)
  })

  it('votes once per term', () => {
    const storage = new MemoryStorage()
    const node = new RawNode({ id: 1, storage })
    node.bootstrap([1, 2, 3])
    const r = node.raft
    r.step(message({ type: 'MsgVote', from: 2, to: 1, term: 5, index: 3, logTerm: 1 }))
    expect(r.vote).toBe(2)
    r.msgs = []
    r.step(message({ type: 'MsgVote', from: 3, to: 1, term: 5, index: 3, logTerm: 1 }))
    expect(r.msgs[0]).toMatchObject({ type: 'MsgVoteResp', to: 3, reject: true })
  })

  it('does not vote for a candidate whose log is behind its own', () => {
    const net = new Net(3)
    net.campaign(1)
    net.isolate(3)
    net.propose(1, 'x') // committed by 1 and 2; 3 never sees it
    net.heal()
    net.isolate(1)
    // 1 is gone. 3 may time out first, but only 2, which has 'x', can win.
    net.tickAll(40)
    expect(net.raft(3).state).not.toBe('leader')
    expect(net.raft(2).state).toBe('leader')
    expect(net.get(2).applied).toEqual(['x'])
  })

  it('pre-vote: a member cut off and back does not depose a healthy leader', () => {
    const net = new Net(3)
    net.campaign(1)
    const term = net.raft(1).term
    net.isolate(3)
    net.tick(3, 100) // it would have bumped its term ~5 times without pre-vote
    expect(net.raft(3).term).toBe(term)
    expect(net.raft(3).state).toBe('pre-candidate')
    net.heal()
    net.tickAll(2)
    expect(net.raft(1).state).toBe('leader')
    expect(net.raft(1).term).toBe(term)
    expect(net.raft(3).lead).toBe(1)
  })

  it('check-quorum: a leader that cannot hear a majority steps down', () => {
    const net = new Net(3)
    net.campaign(1)
    net.isolate(1)
    net.tick(1, 25)
    expect(net.raft(1).state).toBe('follower')
  })

  it('a member in a leader lease ignores votes from a disruptive candidate', () => {
    const net = new Net(3)
    net.campaign(1)
    const r2 = net.raft(2)
    const term = r2.term
    r2.step(message({ type: 'MsgVote', from: 3, to: 2, term: term + 1, index: 100, logTerm: term }))
    expect(r2.term).toBe(term) // it heard from the leader recently: ignored
    expect(r2.lead).toBe(1)
  })
})

describe('log replication', () => {
  it('commits on a majority and applies in the same order everywhere', () => {
    const net = new Net(3)
    net.campaign(1)
    for (const x of ['a', 'b', 'c']) net.propose(1, x)
    for (const id of [1, 2, 3]) expect(net.get(id).applied).toEqual(['a', 'b', 'c'])
  })

  it('a follower forwards proposals to the leader', () => {
    const net = new Net(3)
    net.campaign(1)
    net.propose(3, 'from-3')
    expect(net.get(1).applied).toEqual(['from-3'])
  })

  it('drops a proposal when no leader is known', () => {
    const net = new Net(3)
    expect(() => net.get(1).node.propose('x')).toThrow(ErrProposalDropped)
  })

  it('a minority cannot commit', () => {
    const net = new Net(3)
    net.campaign(1)
    net.isolate(1)
    net.propose(1, 'lost')
    expect(net.raft(1).raftLog.lastIndex()).toBeGreaterThan(net.raft(1).raftLog.committed)
    expect(net.get(1).applied).toEqual([])
  })

  it('a deposed leader’s uncommitted entries are overwritten by the new leader’s log', () => {
    const net = new Net(3)
    net.campaign(1)
    net.propose(1, 'a')
    net.isolate(1)
    net.propose(1, 'stale-1')
    net.propose(1, 'stale-2')
    net.tickAll(40) // 1 steps down (check-quorum), 2 or 3 is elected
    const leader = net.leaders()[0]!
    expect([2, 3]).toContain(leader)
    net.propose(leader, 'b')
    net.heal()
    net.tickAll(3) // 1 hears from the new leader
    net.propose(leader, 'c')
    expect(net.log(1)).toEqual(net.log(leader))
    expect(net.log(1).join()).not.toContain('stale')
    for (const id of [1, 2, 3]) expect(net.get(id).applied).toEqual(['a', 'b', 'c'])
  })

  it('a leader never commits an entry from an earlier term by counting replicas (Figure 8)', () => {
    const storage = new MemoryStorage()
    storage.append([
      { term: 1, index: 1, type: 'normal' },
      { term: 2, index: 2, type: 'normal' },
    ])
    const log = new RaftLog(storage)
    expect(log.maybeCommit(2, 3)).toBe(false) // entry 2 is from term 2; we lead in term 3
    log.append([{ term: 3, index: 3, type: 'normal' }])
    expect(log.maybeCommit(3, 3)).toBe(true) // committing it commits 2 as well
    expect(log.committed).toBe(3)
  })
})

describe('snapshots', () => {
  it('a follower too far behind gets a snapshot instead of entries', () => {
    const net = new Net(3)
    net.campaign(1)
    net.isolate(3)
    for (let i = 0; i < 20; i++) net.propose(1, `v${i}`)
    // The leader snapshots its state and drops the log before it.
    const leader = net.get(1)
    const applied = leader.node.raft.raftLog.applied
    leader.storage.createSnapshot(applied, { voters: [1, 2, 3] }, JSON.stringify(leader.applied))
    leader.storage.compact(applied)
    net.heal()
    net.tickAll(2)
    const follower = net.get(3)
    expect(follower.storage.snapshot().index).toBe(applied)
    expect(JSON.parse(follower.storage.snapshot().data)).toHaveLength(20)
    net.propose(1, 'after')
    net.tickAll(1) // the next heartbeat carries the commit index
    expect(follower.applied).toEqual(['after']) // the rest came in the snapshot
  })
})

describe('membership', () => {
  it('adds a member through the log, and it catches up', () => {
    const net = new Net(3)
    net.campaign(1)
    net.propose(1, 'before')
    net.add(4) // empty, not bootstrapped: it learns everything from the leader
    net.get(1).node.proposeConfChange({ type: 'add-node', nodeId: 4 })
    net.settle()
    net.tickAll(2)
    expect(net.get(1).node.status().voters).toEqual([1, 2, 3, 4])
    net.propose(1, 'after')
    expect(net.get(4).applied).toEqual(['before', 'after'])
    expect(net.get(4).node.status().voters).toEqual([1, 2, 3, 4])
  })

  it('removing a member shrinks the quorum', () => {
    const net = new Net(3)
    net.campaign(1)
    net.get(1).node.proposeConfChange({ type: 'remove-node', nodeId: 3 })
    net.settle()
    net.isolate(3)
    net.isolate(2) // with 3 gone, 1 and 2 are the cluster: 1 alone is not a majority of 2
    net.propose(1, 'x')
    expect(net.get(1).applied).toEqual([])
    net.heal()
    net.isolate(3)
    net.tickAll(2)
    expect(net.get(1).applied).toEqual(['x'])
  })
})

describe('ReadIndex', () => {
  it('the leader answers with its commit index after a heartbeat round confirms it still leads', () => {
    const net = new Net(3)
    net.campaign(1)
    net.propose(1, 'a')
    net.get(1).node.readIndex('r1')
    net.settle()
    expect(net.get(1).readStates).toEqual([{ index: net.raft(1).raftLog.committed, requestCtx: 'r1' }])
  })

  it('a follower asks the leader', () => {
    const net = new Net(3)
    net.campaign(1)
    net.propose(1, 'a')
    net.get(3).node.readIndex('r3')
    net.settle()
    expect(net.get(3).readStates).toEqual([{ index: net.raft(1).raftLog.committed, requestCtx: 'r3' }])
  })

  it('a leader cut off from the majority cannot answer', () => {
    const net = new Net(3)
    net.campaign(1)
    net.isolate(1)
    net.get(1).node.readIndex('r')
    net.settle()
    expect(net.get(1).readStates).toEqual([])
  })
})
