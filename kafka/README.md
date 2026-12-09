# Kafka — conceptual model

A small, readable reimplementation of the core ideas behind
[**Apache Kafka**](https://github.com/apache/kafka), the distributed event
streaming platform, in TypeScript. It is meant to be studied, not used in
production: about 3,000 lines of code (about 4,200 with comments) that show
how the real system works. The whole cluster runs in one process: a
controller, three brokers and the network between them, which you can break
on purpose. It covers the broker side (the log, replication, the
controller, the group and transaction coordinators) and the clients (the
producer and the consumer). Requests, error codes, states and configuration
names follow Kafka 4 in KRaft mode, so the original's source reads as a
familiar place afterwards.

Original project: **https://github.com/apache/kafka**

## Architecture in one picture

```
                 ┌──────────── controller: __cluster_metadata (a log) ────────────┐
                 │ RegisterBroker · FenceBroker · Topic · Partition{leader, isr, epoch}
                 └───▲ heartbeats, AlterPartition          │ brokers long-poll the log
                     │                                     ▼
 Producer            │      broker 1 (leader of p0)           broker 2 (follower of p0)
 send() ─► accumulator ──► Produce(acks=all) ─► Log p0 ◄──Fetch(offset = my LEO)── Log p0
 (batch per partition,      seq check: dup?      │ segments + sparse index      appendAsFollower
  linger.ms, retries)       append, wait until   │ HW = min LEO over the ISR    HW from the leader
                            HW passes the batch  │
                                                 ▼  Fetch(offset, read_committed): up to HW or LSO
 Consumer ◄────────────────────────────── batches + aborted txns ─── skip ABORTed, hide markers
 poll(): JoinGroup ─► leader assigns ─► SyncGroup ─► heartbeats ─► commit offsets
                     │                                       │
          group coordinator = leader of               transaction coordinator = leader of
          __consumer_offsets[hash(group)]             __transaction_state[hash(txnId)]
          (state rebuilt by reading that partition)   Ongoing → PrepareCommit → markers → Complete
```

| Concept | Where |
| --- | --- |
| Records, batches, error codes | [src/protocol.ts](src/protocol.ts) |
| A segment and its sparse offset index | [src/log/segment.ts](src/log/segment.ts) |
| The log: append, read, leader epochs, truncation, retention | [src/log/log.ts](src/log/log.ts) |
| Producer state: idempotence (sequence numbers) and open transactions | [src/log/producer-state.ts](src/log/producer-state.ts) |
| Compaction (the log cleaner) | [src/log/cleaner.ts](src/log/cleaner.ts) |
| Cluster metadata as a log of records | [src/server/metadata.ts](src/server/metadata.ts) |
| The controller: fencing, leader election, AlterPartition | [src/server/controller.ts](src/server/controller.ts) |
| A replica: high watermark, ISR, acks=all, divergence | [src/server/partition.ts](src/server/partition.ts) |
| Requests that wait (acks=all, long polls) | [src/server/purgatory.ts](src/server/purgatory.ts) |
| The broker: following metadata, the replica fetcher, request handlers | [src/server/broker.ts](src/server/broker.ts) |
| Consumer groups and committed offsets | [src/server/group-coordinator.ts](src/server/group-coordinator.ts) |
| Transactions | [src/server/transaction-coordinator.ts](src/server/transaction-coordinator.ts) |
| The network, and its failures | [src/server/network.ts](src/server/network.ts) |
| A cluster in one process | [src/server/cluster.ts](src/server/cluster.ts) |
| Client metadata, retries, finding coordinators | [src/client/metadata.ts](src/client/metadata.ts) |
| Partitioners: murmur2 and sticky | [src/client/partitioner.ts](src/client/partitioner.ts) |
| The record accumulator | [src/client/accumulator.ts](src/client/accumulator.ts) |
| The producer, idempotence and the transaction API | [src/client/producer.ts](src/client/producer.ts) |
| The consumer: groups, fetching, read_committed | [src/client/consumer.ts](src/client/consumer.ts) |
| Partition assignors | [src/client/assignors.ts](src/client/assignors.ts) |

## Getting started

Requires **Node.js 22.18+**, so that `.ts` files run directly. There are no
runtime dependencies and nothing to install besides the dev tools.

```bash
npm install
npm test          # the log, replication, producer, consumer groups and transactions
npm run typecheck # tsc --noEmit
npm run example   # orders to invoices, exactly once, while a broker dies and a zombie is fenced
```

## API

### The cluster

```ts
import { Cluster, Producer, Consumer } from './src/index.ts'

const cluster = await Cluster.start({ brokers: 3 }) // also creates __consumer_offsets and __transaction_state
await cluster.createTopic('orders', { partitions: 3, replicationFactor: 3, config: { minInsyncReplicas: 2 } })

cluster.describe('orders')   // per partition: replicas, isr, leader, leaderEpoch, each replica's LEO and HW
await cluster.stopBroker(1)  // a crash: the controller notices when heartbeats stop
await cluster.stopBroker(2, { graceful: true }) // a controlled shutdown: leaderships move at once
await cluster.startBroker(1) // replays the metadata log, truncates if it diverged, catches up, rejoins the ISR
cluster.isolate(3)           // a network partition: broker 3 is up but reaches no one
cluster.heal(3)
cluster.network.loseResponses(1) // the next client request to broker 1 takes effect, but its answer is lost
```

`Cluster.start` options: `brokers`, `broker` (a partial `BrokerConfig`),
`controller` (`brokerSessionTimeoutMs`), `offsetsTopicPartitions` and
`transactionStatePartitions` (5 each; 50 in Kafka).

Topic configuration (`TopicConfig`, Kafka's names in camelCase):
`segmentBytes`, `segmentMs`, `indexIntervalBytes`, `cleanupPolicy`
(`delete` or `compact`), `retentionMs`, `retentionBytes`,
`deleteRetentionMs`, `minInsyncReplicas`, `uncleanLeaderElection`.

Broker configuration (`BrokerConfig`): `replicaLagTimeMaxMs`,
`replicaFetchWaitMaxMs`, `replicaFetchMaxBytes`, `replicaFetchBackoffMs`,
`brokerHeartbeatIntervalMs`, `logRetentionCheckIntervalMs`,
`logCleanerBackoffMs`, `groupInitialRebalanceDelayMs`,
`transactionAbortTimedOutTransactionCleanupIntervalMs`, `requestTimeoutMs`.
Defaults are Kafka's.

### Producer

```ts
const producer = new Producer(cluster, { acks: 'all', lingerMs: 5 }) // idempotent by default
const meta = await producer.send({ topic: 'orders', key: 'ana', value: '{"total": 30}' })
// { topic: 'orders', partition: 2, offset: 0 }, once the whole ISR has it
await producer.flush()
await producer.close()
```

| Option | Default | Meaning |
| --- | --- | --- |
| `acks` | `'all'` | `'all'` (or `-1`): every ISR member has the batch. `1`: the leader wrote it. `0`: do not wait. |
| `lingerMs` | `5` | How long a batch waits for more records. |
| `batchSize` | `16384` | Bytes per batch; a full batch is sent at once. |
| `enableIdempotence` | `true` | Producer id + sequence numbers: retries never duplicate. Requires `acks: 'all'`. |
| `transactionalId` | none | Turns on transactions; stable across restarts of the same logical producer. |
| `transactionTimeoutMs` | `60000` | The coordinator aborts (and fences) a transaction open longer than this. |
| `retryBackoffMs` | `100` | Pause before a retry. |
| `deliveryTimeoutMs` | `120000` | Give up on a record this long after `send()`. |
| `requestTimeoutMs` | `30000` | How long a leader may take to answer, acks=all included. |

A record with a key goes to `murmur2(key) % partitions`, the Java client's
function. A record without one goes to the *sticky* partition, which
changes each time its batch is sent. `partition` overrides both.

### Consumer

```ts
const consumer = new Consumer(cluster, { groupId: 'billing', autoOffsetReset: 'earliest' })
consumer.subscribe(['orders'], {
  onPartitionsRevoked: (tps) => {/* last chance to commit */},
  onPartitionsAssigned: (tps) => {},
})
for (;;) {
  const records = await consumer.poll(1000) // [{ topic, partition, offset, key, value, timestamp, headers }]
  for (const record of records) handle(record)
  await consumer.commitSync() // or let enableAutoCommit do it
}
```

| Option | Default | Meaning |
| --- | --- | --- |
| `groupId` | none | Needed for `subscribe()` and for committing. |
| `isolationLevel` | `'read_uncommitted'` | `'read_committed'`: only committed transactions, and never past the last stable offset. |
| `autoOffsetReset` | `'latest'` | Where to start without a committed offset: `'earliest'`, `'latest'` or `'none'` (throw). |
| `enableAutoCommit` / `autoCommitIntervalMs` | `true` / `5000` | Commit the positions from `poll()`, periodically and on close. |
| `sessionTimeoutMs` / `heartbeatIntervalMs` | `45000` / `3000` | Missing heartbeats for this long removes the member. |
| `rebalanceTimeoutMs` | `300000` | How long a rebalance waits for members to rejoin. |
| `maxPollRecords` | `500` | At most this many records per `poll()`. |
| `fetchMaxWaitMs` | `500` | How long a fetch waits on the broker when there is no data. |
| `assignors` | `[RangeAssignor]` | Supported assignors, preferred first. Also `RoundRobinAssignor`. |

Other methods: `assign(partitions)` (no group membership), `assignment()`,
`position(tp)`, `seek(tp, offset)`, `committed(partitions)`,
`currentOffsets()`, `groupMetadata()`, `close()` (commits, then leaves the
group so it rebalances at once).

### Transactions

```ts
const producer = new Producer(cluster, { transactionalId: 'billing-1' })
await producer.initTransactions() // fences any older instance with the same id

const records = await consumer.poll(1000) // consumer: isolationLevel 'read_committed', enableAutoCommit false
producer.beginTransaction()
try {
  for (const r of records) await producer.send({ topic: 'invoices', key: r.key, value: invoiceFor(r) })
  await producer.sendOffsetsToTransaction(consumer.currentOffsets(), consumer.groupMetadata())
  await producer.commitTransaction() // output and input progress, atomically
} catch (error) {
  if (producer.transactionState === 'FATAL_ERROR') throw error // fenced: a newer instance took over
  await producer.abortTransaction() // then seek back to the committed offsets and try again
}
```

`transactionState` is the Java client's state machine: `UNINITIALIZED`,
`READY`, `IN_TRANSACTION`, `COMMITTING`, `ABORTING`, `ABORTABLE_ERROR`,
`FATAL_ERROR`.

### Behaviors that match Kafka

- **Committed means replicated.** The high watermark is the smallest log
  end offset among the ISR; consumers never read past it, and acks=all
  answers once it passes the batch. A follower that falls behind for
  `replicaLagTimeMaxMs` leaves the ISR instead of holding everyone back,
  and rejoins when it reaches the HW. With fewer than `minInsyncReplicas`
  in the ISR, acks=all writes are refused.
- **Elections are clean by default.** Only an ISR member can become leader.
  With none alive, the partition goes offline and waits for one, unless
  `uncleanLeaderElection` is set, in which case committed data can be
  lost. Every new leader bumps the leader epoch, and requests with an older
  epoch are refused.
- **Divergence is repaired with epochs (KIP-101).** A replica that comes
  back asks the leader where its last epoch ended and truncates there, so
  records only it had (written with acks=1 and never replicated) are
  dropped rather than mixed with the new leader's.
- **Brokers decide nothing alone.** Leadership and ISR changes go through
  the controller and the metadata log. A broker that stops heartbeating
  is fenced, and a restarted one gets a new epoch.
- **Idempotence**: the partition keeps the last five batches of each
  producer. A retry of one of them returns its original offset, a gap in
  the sequence is refused, and an older epoch is fenced.
- **Transactions**: data is written as it is sent, and commit only adds a
  marker per partition. PrepareCommit in `__transaction_state` is the
  commit point; a new coordinator finishes what an old one started.
  read_committed consumers stop at the last stable offset (the first open
  transaction) and skip aborted batches, using the aborted-transactions
  list the broker sends with each fetch.
- **Coordinators fail over with partitions.** Group and transaction state
  lives in compacted internal topics. The leader of a partition is the
  coordinator for the keys that hash to it, and a new leader rebuilds the
  state by reading the partition.
- **Groups**: the classic protocol, with eager rebalancing. A heartbeat
  answers `REBALANCE_IN_PROGRESS` to tell members to rejoin. The group's
  leader runs the assignor, and commits carry the generation, so a member
  that missed a rebalance cannot commit.
- **Long polls everywhere**: idle consumer fetches, follower fetches and
  brokers following the metadata log all wait on the other side for new
  data instead of polling.

## What this model leaves out

This model covers only the core of Kafka. It does not include:

- a wire protocol, bytes, compression, CRCs, files and fsync: logs live in
  memory (the "disk" is a map that survives a broker restart), and records
  carry strings
- the Raft quorum behind the controller: here the controller is a single
  node that never fails
- Kafka Streams, Connect, MirrorMaker, share groups (queues), tiered
  storage, quotas, ACLs, SASL/TLS and the admin client (beyond
  `createTopic`)
- the new consumer group protocol (KIP-848) and cooperative and sticky
  assignors: only the classic protocol, with eager rebalancing; also static
  membership and `max.poll.interval.ms` enforcement
- more than one in-flight batch per partition (Kafka allows five, kept in
  order by the sequence numbers), epoch bumps for idempotent producers after
  a failed batch (KIP-360), and transaction protocol v2 (KIP-890)
- in the log: time indexes and `offsetsForTimes`, producer state snapshots,
  merging small segments during compaction, removing markers and empty
  batches after compaction, deleting an expired active segment, and log
  recovery after an unclean shutdown
- partition reassignment, preferred leader election, adding partitions,
  deleting topics, follower fetching (KIP-392), and the per-leader grouping
  of replica fetchers (here each partition has its own loop)
- coordinator loading in the background (`COORDINATOR_LOAD_IN_PROGRESS`):
  the logs are in memory, so loading is immediate

## Tests

| File | What it proves |
| --- | --- |
| [test/log.test.ts](test/log.test.ts) | Offsets and whole batches, segment rolls by size and age, a sparse index, reads bounded by bytes and offsets, retention by time and size (never above the HW), compaction (latest value, tombstones, open and aborted transactions), producer state (duplicates, sequence gaps, fencing, the first unstable offset), leader epochs and truncation |
| [test/replication.test.ts](test/replication.test.ts) | Replica placement, acks=all and acks=1, the HW held back by a cut-off follower until the ISR shrinks, `minInsyncReplicas`, ISR expansion, failover with a new epoch and no data lost, controlled shutdown, KIP-101 truncation of an isolated old leader, offline partitions and unclean elections, the metadata log and broker epochs, a follower behind the log start |
| [test/producer.test.ts](test/producer.test.ts) | murmur2 against the Java client's vectors, keys to partitions, sticky partitioning, linger and batch size, flush, acks=0, a lost response retried without and with idempotence, ordered retries through a failover, delivery timeout |
| [test/consumer.test.ts](test/consumer.test.ts) | earliest and latest, long polls, `maxPollRecords`, seeks, reading through a failover, range splits, rebalances on join and leave, session expiry, the rebalance listener, resuming from commits, stale generations refused, auto-commit, coordinator failover, both assignors and protocol selection |
| [test/transactions.test.ts](test/transactions.test.ts) | Atomic visibility across partitions, aborts skipped by read_committed only, the last stable offset, coordinator states, call order, zombie fencing, transaction timeouts, offsets committed and rolled back with the transaction, `UNSTABLE_OFFSET_COMMIT`, a commit finished by a new coordinator |
