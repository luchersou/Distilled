# etcd: a conceptual model

A small, readable reimplementation of the core ideas behind
[**etcd**](https://github.com/etcd-io/etcd), the distributed key-value store
that holds Kubernetes' state, in TypeScript. It is meant to be studied, not
used in production. It is about 2,400 lines of code (about 3,100 with
comments) and shows how the real system works. It covers:

- Raft, after [etcd-io/raft](https://github.com/etcd-io/raft): a pure state
  machine driven by `tick` and `step`. It has elections with pre-vote and
  check-quorum, log replication with probing, snapshots for followers too far
  behind, membership changes, and ReadIndex for linearizable reads;
- the server loop around it, in etcd's order: persist, then send, then apply;
- a write-ahead log and snapshot files on a disk that loses what was not
  fsynced;
- the MVCC store, with revisions, history, compaction and transactions;
- watch, which can resume from a past revision;
- leases, timed only by the leader;
- a client that fails over between members;
- a simulated network and clock to break all of it on purpose.

It has no runtime dependencies. Names, data structures and log lines follow
etcd and its Raft library, so their source reads as a familiar place
afterwards.

Original projects: **https://github.com/etcd-io/etcd** and
**https://github.com/etcd-io/raft**

## Architecture in one picture

```
 client ── put / get / txn / watch / lease ──► any member
                                                   │
 ┌─ EtcdServer ────────────────────────────────────┼──────────────────────────────┐
 │                                                 ▼                              │
 │  write: propose {id, request} ──► RawNode   read: ReadIndex ──► wait until     │
 │         wait for id to be applied    │            applied ≥ index, read locally │
 │                                      ▼                                         │
 │   Raft (pure: step(msg), tick())                                               │
 │     follower ⇄ pre-candidate → candidate → leader                              │
 │     leader: progress per follower (probe / replicate / snapshot)               │
 │             commit = what a majority has, from its own term                    │
 │                                      │                                         │
 │                                      ▼  Ready                                  │
 │   1. persist   snapshot file ─► WAL: entries + hard state ─► fsync             │
 │   2. storage   the in-memory log Raft reads                                   │
 │   3. send      messages to peers ─────────────────────────────► network       │
 │   4. apply     committed entries, in order, on every member:                  │
 │                  request ─► MVCC store (revisions) ─► watchers                │
 │                  lease grant/revoke ─► lessor ─► deletes its keys             │
 │                  conf change ─► voters                                        │
 │   5. reads     answer ReadIndex waits                                         │
 │   6. advance   and, every N entries, snapshot the state and compact the log   │
 └────────────────────────────────────────────────────────────────────────────────┘

 restart:  newest snapshot file ─► state, then the WAL after it ─► Raft's log
```

| Concept | Where |
| --- | --- |
| Entries, messages, hard state, snapshots | [src/raft/types.ts](src/raft/types.ts) |
| Raft's storage: the stable log, snapshots, compaction | [src/raft/storage.ts](src/raft/storage.ts) |
| The log: unstable and stable parts, conflicts, the commit rule | [src/raft/log.ts](src/raft/log.ts) |
| Progress per follower, quorums, vote counting | [src/raft/tracker.ts](src/raft/tracker.ts) |
| Raft itself: terms, elections, replication, ReadIndex, membership | [src/raft/raft.ts](src/raft/raft.ts) |
| RawNode: Ready and advance, bootstrapping a cluster | [src/raft/rawnode.ts](src/raft/rawnode.ts) |
| MVCC: revisions, key generations, compaction, write transactions | [src/mvcc/kvstore.ts](src/mvcc/kvstore.ts) |
| Watch: synced and unsynced watchers, compacted history | [src/mvcc/watchable.ts](src/mvcc/watchable.ts) |
| Leases: the primary lessor, expiry, keep-alive | [src/lease/lessor.ts](src/lease/lessor.ts) |
| A disk that can crash | [src/wal/disk.ts](src/wal/disk.ts) |
| The WAL: framed records, checksums, torn writes, when to fsync | [src/wal/wal.ts](src/wal/wal.ts) |
| Snapshot files | [src/wal/snap.ts](src/wal/snap.ts) |
| Applying a request: txn compares, put, range, delete, compact, leases | [src/server/apply.ts](src/server/apply.ts) |
| The server: the Ready loop, proposals and waits, reads, restart | [src/server/server.ts](src/server/server.ts) |
| The client: retries, failover, transactions, re-watching | [src/client/client.ts](src/client/client.ts) |
| Simulated time, network and cluster | [src/sim/](src/sim/) |

## Getting started

Requires **Node.js 22.18+**, which runs `.ts` files directly.

```bash
npm install
npm test          # Raft, MVCC, the WAL, and whole clusters under faults
npm run typecheck # tsc --noEmit
npm run example   # a tour: an election, watch, a lock, a lease, crashes, a partition, snapshots, a new member
FUZZ_SEEDS=500 npm test   # the randomized fault test with 500 seeds instead of 4
```

## API

A cluster runs in one process, in simulated time:

```ts
import { Cluster, compare, op } from './src/index.ts'

const cluster = new Cluster({ size: 3, seed: 1 })
await cluster.waitForLeader()
const client = cluster.client()

// Every call is a promise that only settles as simulated time passes: `run` drives it.
await cluster.run(client.put('config/a', '1'))
const { kvs, revision } = await cluster.run(client.get('config/', { prefix: true }))
await cluster.run(client.get('config/a', { revision: 2 }))       // the past
await cluster.run(client.get('config/a', { serializable: true })) // local, maybe stale
await cluster.run(client.delete('config/', { prefix: true }))

const { succeeded } = await cluster.run(
  client.txn().if(compare.version('lock', '=', 0)).then(op.put('lock', 'me')).else(op.get('lock')).commit(),
)

const watch = client.watch('config/', { prefix: true, startRevision: 2 }, (r) => r.events)
const lease = await cluster.run(client.lease.grant(10)) // seconds
await cluster.run(client.put('alive', 'yes', { lease: lease.id }))
await cluster.run(client.lease.keepAlive(lease.id))
await cluster.run(client.compact(revision))
```

Breaking it:

```ts
cluster.crash(id, tornBytes)        // power off: unsynced writes are lost
cluster.restart(id)                 // rebuild from the member's disk
cluster.network.partition([1, 2], [3, 4, 5])
cluster.network.isolate(id, cluster.ids)
cluster.network.dropRate = 0.2
cluster.network.heal()
await cluster.addMember(4)
await cluster.removeMember(2)
await cluster.advance(5_000)        // let 5 s pass
await cluster.until(() => condition)
```

Raft stands on its own, too. Drive it as etcd does:

```ts
import { RawNode, MemoryStorage } from './src/index.ts'

const storage = new MemoryStorage()
const node = new RawNode({ id: 1, storage })
node.bootstrap([1, 2, 3])
// node.tick() on a timer, node.step(msg) for each message, node.propose(data), then:
while (node.hasReady()) {
  const rd = node.ready()
  storage.append(rd.entries)                      // persist first,
  send(rd.messages)                               // then send,
  for (const e of rd.committedEntries) apply(e)   // then apply
  node.advance(rd)
}
```

### Behaviors that match etcd

- **Persist, then send, then apply.** A follower acknowledges entries only
  once they are fsynced. If it acknowledged earlier, a crash could lose
  entries the leader had already counted toward a majority, and those writes
  were committed.
- **The WAL fsyncs only when Raft needs it.** New entries and a new term or
  vote are synced. A commit index alone is not: a member that forgets it
  learns it again from the leader. A torn record at the end of the WAL comes
  from a crash mid-write and is cut off. A bad record anywhere else is
  corruption, and the member refuses to start.
- **Elections.** Every member waits a random election timeout of 10 to 20
  ticks, so one usually starts before the others. A member votes once per
  term, and only for a candidate whose log is at least as up to date as its
  own. Because of that rule, a new leader holds every committed entry.
- **Pre-vote.** Before raising its term, a candidate asks whether it could
  win. A member cut off by a partition keeps failing that check, so its term
  stays where it was. When it comes back, it cannot depose a healthy leader.
- **Check-quorum and the leader lease.** A leader that has not heard from a
  majority within an election timeout steps down. A member that heard from
  its leader within that time ignores vote requests.
- **Replication.** For each follower, the leader probes until their logs
  match, then streams entries optimistically. A follower that rejects an
  append sends its last index as a hint, so the leader backs up quickly.
  Conflicting entries the follower holds are overwritten. Committed entries
  never are.
- **The commit rule.** A leader commits only entries from its own term by
  counting replicas; earlier entries get committed along with them. That is
  Raft's Figure 8. This is also why a new leader appends an empty entry.
- **Snapshots.** Every `snapshotCount` applied entries, a member saves its
  whole state (store and leases) to a snapshot file and compacts its log,
  keeping `catchUpEntries` entries for followers just a little behind. A
  follower further behind than that receives the snapshot instead.
- **Membership changes go through the log**, one at a time, and take effect
  when applied. A new member starts empty and learns everything, including
  the cluster's membership, from the leader. A member removed from the
  cluster stops.
- **Linearizable reads use ReadIndex.** The member takes the leader's commit
  index, which the leader confirms by hearing from a majority. It then waits
  until it has applied that index and reads locally. Nothing is written to
  the log. A new leader holds reads until it has committed an entry of its
  own term. Serializable reads skip all of that.
- **MVCC.** Each write transaction moves the store to the next revision.
  Every change in a transaction shares that revision, with sub-revisions for
  their order. A key keeps generations of revisions, and a delete leaves a
  tombstone. Compaction drops history before a revision but keeps each key's
  latest version. Reading a compacted revision fails, and so does reading a
  future one.
- **Watch** can start in the past. The watcher catches up from history, then
  follows live. If the history it needs was compacted, it is told the
  compact revision and canceled. The client re-watches on another member
  from the revision after the last one it saw.
- **Leases** are granted and revoked through Raft, so every member deletes a
  lease's keys at the same revision. Expiry is not replicated: only the
  leader times leases, and keep-alives go to the leader. A new leader gives
  every lease a full TTL, because it cannot know how long the old leader had
  left.
- **Proposals can be lost.** A proposal forwarded to a leader that just went
  away is dropped, and the request times out. The client retries a write
  only when it surely never entered the log. A timed-out write may still
  have committed.

## What this model leaves out

This model covers only the core of etcd and its Raft library. It does not
include:

- in Raft: joint consensus (several membership changes at once), learners,
  leadership transfer, flow control (inflight limits and message sizes), the
  lease-based read option, async storage writes, and leader-side batching;
- in the server: gRPC and the HTTP gateway, authentication and RBAC, the
  cluster's member list (names, peer and client URLs), quotas and alarms,
  defragmentation, corruption checks, downgrades, and discovery;
- in storage: bbolt (the store lives in memory and is saved whole in each
  snapshot), WAL segment files and their cut-over, and preallocation;
- in the client: balancing across endpoints, keep-alive streams, and the
  concurrency package (sessions, mutexes, elections) built on leases and
  transactions;
- a real network and clock: members exchange messages through a simulated
  network, and time is simulated.

## Tests

| File | What it proves |
| --- | --- |
| [test/raft.test.ts](test/raft.test.ts) | Elections from a campaign and from ticks alone. One vote per term. No vote for a log that is behind. Pre-vote keeps a returning member from deposing the leader. Check-quorum makes an isolated leader step down. The leader lease ignores disruptive candidates. Replication applies in the same order everywhere; follower proposals are forwarded and dropped without a leader. A minority cannot commit. A deposed leader's uncommitted entries are overwritten. The Figure 8 rule. A snapshot sent to a lagging follower. Adding and removing members. ReadIndex on the leader, from a follower, and blocked in a minority. |
| [test/mvcc.test.ts](test/mvcc.test.ts) | Revisions, versions and create revisions; reading the past; generations after a delete; ranges and prefixes; transactions that share a revision and see their own writes; compaction; snapshots. Watch: live events, catch-up from history, compacted watchers, catching up after a snapshot replaces the state, cancel. A txn as compare-and-swap. Leases: revoking deletes keys, only the primary times them, a full TTL after promotion, detaching a key put again without the lease. |
| [test/wal.test.ts](test/wal.test.ts) | Replay of entries and hard state. A later entry replaces the tail. When it fsyncs and when it doesn't. A crash loses only unsynced writes. A torn tail is cut and the log keeps going. Corruption in the middle is an error. Replay after a snapshot. The newest intact snapshot file is loaded. |
| [test/cluster.test.ts](test/cluster.test.ts) | Through the client: put, get, delete, prefixes, the past. A linearizable read on a follower. A lock with a txn. The leader crashes and no acknowledged write is lost. A partitioned minority can neither write nor read linearizably, while serializable reads go stale. Every member crashes and comes back. A torn WAL record. A lossy network. A member brought back by a snapshot, then from its own. Joining and leaving. Leases expiring for watchers, kept alive, and reset by a new leader. A watch that survives its member. A compacted watch. Randomized faults (crashes with torn writes, partitions, drops) checking one leader per term, the same state on every member, log matching, and no acknowledged write lost. |
