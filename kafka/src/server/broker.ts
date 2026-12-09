/**
 * A broker: a process that stores partitions and answers requests.
 *
 * A broker has very little logic of its own. It follows the metadata log,
 * and each partition record tells it what to be for that partition: leader,
 * follower, or nothing. As a follower it runs a fetcher that copies the
 * leader's log. As a leader it answers produce and fetch requests. That is
 * most of Kafka.
 *
 * The two coordinators are not separate services either. The group
 * coordinator for a group is whichever broker leads the partition of
 * `__consumer_offsets` that the group hashes to, and the transaction
 * coordinator works the same way with `__transaction_state`. When that
 * leadership moves, the coordinator moves with it: the new leader reads
 * the partition and rebuilds the state. Failover of the coordinators comes
 * from the replication of partitions.
 *
 * `logs` is the broker's disk: it survives `stop()` and `start()`. All
 * the rest is memory, rebuilt on restart from the metadata log and from the
 * logs themselves.
 */
import { cleanLog } from '../log/cleaner.ts'
import { Log } from '../log/log.ts'
import {
  KafkaError,
  NO_SEQUENCE,
  coordinatorPartition,
  deferred,
  hasCode,
  sleep,
  tpKey,
  type BatchInput,
  type ControlType,
  type Deferred,
  type TopicPartition,
} from '../protocol.ts'
import { GroupCoordinator } from './group-coordinator.ts'
import { MetadataImage, type MetadataRecord, type PartitionState } from './metadata.ts'
import type { Network } from './network.ts'
import { Partition, type Acks, type FetchResult, type IsolationLevel } from './partition.ts'
import { Purgatory } from './purgatory.ts'
import { TransactionCoordinator } from './transaction-coordinator.ts'

export const OFFSETS_TOPIC = '__consumer_offsets'
export const TRANSACTION_TOPIC = '__transaction_state'

export interface BrokerConfig {
  /** Drop a follower from the ISR after this long without catching up (`replica.lag.time.max.ms`). */
  readonly replicaLagTimeMaxMs: number
  /** How long a follower's fetch waits on the leader for new data (`replica.fetch.wait.max.ms`). */
  readonly replicaFetchWaitMaxMs: number
  readonly replicaFetchMaxBytes: number
  /** Pause after a failed fetch or metadata read (`replica.fetch.backoff.ms`). */
  readonly replicaFetchBackoffMs: number
  readonly brokerHeartbeatIntervalMs: number
  readonly logRetentionCheckIntervalMs: number
  /** How often the cleaner looks for compacted logs to clean (`log.cleaner.backoff.ms`). */
  readonly logCleanerBackoffMs: number
  /** How long the first rebalance of an empty group waits for more members (`group.initial.rebalance.delay.ms`). */
  readonly groupInitialRebalanceDelayMs: number
  /** How often the transaction coordinator aborts transactions that ran past their timeout. */
  readonly transactionAbortTimedOutTransactionCleanupIntervalMs: number
  /** How long a coordinator waits for its own writes to be replicated. */
  readonly requestTimeoutMs: number
}

export const DEFAULT_BROKER_CONFIG: BrokerConfig = {
  replicaLagTimeMaxMs: 30_000,
  replicaFetchWaitMaxMs: 500,
  replicaFetchMaxBytes: 1024 * 1024,
  replicaFetchBackoffMs: 1000,
  brokerHeartbeatIntervalMs: 2000,
  logRetentionCheckIntervalMs: 300_000,
  logCleanerBackoffMs: 15_000,
  groupInitialRebalanceDelayMs: 3000,
  transactionAbortTimedOutTransactionCleanupIntervalMs: 10_000,
  requestTimeoutMs: 30_000,
}

export interface FetchRequest {
  readonly tp: TopicPartition
  readonly fetchOffset: number
  readonly maxBytes: number
  readonly leaderEpoch?: number
}

export type FetchResponse = { readonly tp: TopicPartition } & ({ readonly result: FetchResult } | { readonly error: KafkaError })

export interface ClusterMetadata {
  readonly brokers: readonly number[]
  readonly topics: ReadonlyMap<string, readonly PartitionState[]>
}

export class Broker {
  readonly id: number
  readonly config: BrokerConfig
  readonly network: Network
  /** The disk. */
  readonly logs = new Map<string, Log>()
  readonly partitions = new Map<string, Partition>()
  readonly purgatory = new Purgatory()
  image = new MetadataImage()
  metadataOffset = 0
  brokerEpoch = -1
  groups: GroupCoordinator
  transactions: TransactionCoordinator
  #stopped: Deferred<void> = deferred()
  #running = false
  #timers: ReturnType<typeof setInterval>[] = []
  readonly #fetchers = new Map<string, object>()
  /** The `replication-offset-checkpoint` file: HWs written to disk, read back on restart. */
  readonly #hwCheckpoint = new Map<string, number>()

  constructor(id: number, network: Network, config: Partial<BrokerConfig> = {}) {
    this.id = id
    this.network = network
    this.config = { ...DEFAULT_BROKER_CONFIG, ...config }
    this.groups = new GroupCoordinator(this)
    this.transactions = new TransactionCoordinator(this)
    network.register(this)
  }

  get running(): boolean {
    return this.#running
  }

  /** Resolves when this incarnation stops: requests in flight to it fail. */
  get stopped(): Promise<void> {
    return this.#stopped.promise
  }

  // ── Lifecycle ────────────────────────────────────────────────────────

  async start(): Promise<void> {
    if (this.#running) return
    this.#running = true
    this.#stopped = deferred()
    this.image = new MetadataImage()
    this.metadataOffset = 0
    this.groups = new GroupCoordinator(this)
    this.transactions = new TransactionCoordinator(this)
    this.brokerEpoch = await this.network.toController(this.id, (c) => c.registerBroker(this.id))
    const incarnation = this.#stopped
    void this.#followMetadata(incarnation)
    const every = (ms: number, task: () => void) => this.#timers.push(setInterval(task, ms))
    every(this.config.brokerHeartbeatIntervalMs, () => void this.#heartbeat())
    every(this.config.replicaLagTimeMaxMs / 2, () => {
      for (const partition of this.partitions.values()) partition.maybeShrinkIsr(Date.now(), this.config.replicaLagTimeMaxMs)
    })
    every(this.config.logRetentionCheckIntervalMs, () => {
      for (const partition of this.partitions.values()) partition.log.deleteOldSegments(partition.highWatermark)
    })
    every(this.config.logCleanerBackoffMs, () => {
      for (const partition of this.partitions.values()) {
        if (partition.log.config.cleanupPolicy === 'compact') cleanLog(partition.log, partition.highWatermark)
      }
    })
    every(this.config.transactionAbortTimedOutTransactionCleanupIntervalMs, () => this.transactions.abortTimedOut())
    // Unfenced on the first heartbeat sent after reading our own registration.
    await this.waitForMetadata(this.brokerEpoch + 1)
    await this.#heartbeat()
  }

  /**
   * A crash by default: nothing is handed over, and the controller notices
   * when the heartbeats stop. With `graceful`, the broker first asks the
   * controller to move its leaderships (controlled shutdown).
   */
  async stop(options: { graceful?: boolean } = {}): Promise<void> {
    if (!this.#running) return
    if (options.graceful) await this.network.toController(this.id, (c) => c.controlledShutdown(this.id)).catch(() => {})
    this.#running = false
    this.#stopped.resolve()
    for (const timer of this.#timers) clearInterval(timer)
    this.#timers = []
    this.#fetchers.clear()
    this.groups.shutdown()
    this.transactions.shutdown()
    for (const [key, partition] of this.partitions) this.#hwCheckpoint.set(key, partition.highWatermark)
    this.partitions.clear()
    this.purgatory.abortAll()
  }

  async #heartbeat(): Promise<void> {
    await this.network
      .toController(this.id, (c) => c.heartbeat(this.id, this.brokerEpoch, this.metadataOffset))
      .catch(() => {}) // unreachable: the controller will fence us; we keep trying
  }

  // ── Following the metadata log ───────────────────────────────────────

  async #followMetadata(incarnation: Deferred<void>): Promise<void> {
    while (this.#running && this.#stopped === incarnation) {
      try {
        const records = await this.network.toController(this.id, (c) =>
          c.fetchMetadata(this.metadataOffset, this.config.replicaFetchWaitMaxMs),
        )
        if (this.#stopped !== incarnation) return
        for (const record of records) this.#apply(record)
      } catch {
        await sleep(this.config.replicaFetchBackoffMs)
      }
    }
  }

  #apply(record: MetadataRecord): void {
    this.image.apply(record)
    this.metadataOffset++
    if (record.type === 'Partition') this.#onPartitionChange(record.state)
    this.purgatory.checkAll()
  }

  /** Waits until this broker has applied the metadata log up to `offset`. */
  async waitForMetadata(offset: number, timeoutMs = 10_000): Promise<void> {
    await this.purgatory.wait(() => this.metadataOffset >= offset, timeoutMs)
  }

  #onPartitionChange(state: PartitionState): void {
    const key = tpKey(state)
    let partition = this.partitions.get(key)
    if (!state.replicas.includes(this.id)) {
      if (partition) this.#resign(partition)
      this.partitions.delete(key)
      this.#fetchers.delete(key)
      return
    }
    if (!partition) {
      let log = this.logs.get(key)
      if (!log) this.logs.set(key, (log = new Log(key, this.image.topics.get(state.topic)!.config)))
      partition = new Partition({
        state: { ...state, leader: -1, leaderEpoch: -1, partitionEpoch: -1 },
        log,
        brokerId: this.id,
        highWatermark: this.#hwCheckpoint.get(key) ?? 0,
        purgatory: this.purgatory,
        alterPartition: (proposal) =>
          this.network.toController(this.id, (c) => c.alterPartition(this.id, this.brokerEpoch, proposal)),
      })
      this.partitions.set(key, partition)
    }
    if (state.leader === this.id) {
      this.#fetchers.delete(key)
      if (partition.isLeader && partition.state.leaderEpoch === state.leaderEpoch) partition.updateState(state)
      else partition.becomeLeader(state)
      if (state.topic === OFFSETS_TOPIC) this.groups.onElection(partition)
      if (state.topic === TRANSACTION_TOPIC) this.transactions.onElection(partition)
    } else {
      const wasLeader = partition.isLeader
      if (partition.becomeFollower(state) || !this.#fetchers.has(key)) void this.#replicate(partition)
      if (wasLeader) this.#resign(partition)
    }
  }

  #resign(partition: Partition): void {
    if (partition.tp.topic === OFFSETS_TOPIC) this.groups.onResignation(partition.tp.partition)
    if (partition.tp.topic === TRANSACTION_TOPIC) this.transactions.onResignation(partition.tp.partition)
  }

  // ── The replica fetcher ──────────────────────────────────────────────

  /**
   * Copies the leader's log, for as long as this broker follows this
   * partition in this leader epoch. Kafka runs one fetcher thread per
   * leader for all its partitions; here each partition has its own loop.
   */
  async #replicate(partition: Partition): Promise<void> {
    const key = tpKey(partition.tp)
    const token = {}
    this.#fetchers.set(key, token)
    const epoch = partition.state.leaderEpoch
    const current = () => this.#running && this.#fetchers.get(key) === token
    let truncated = false
    while (current()) {
      const leader = partition.state.leader
      try {
        if (leader < 0) throw new KafkaError('LEADER_NOT_AVAILABLE')
        if (!truncated) {
          await this.#truncateToLeader(partition, leader, epoch)
          truncated = true
          continue
        }
        const [response] = (await this.network.send(this.id, leader, (b) =>
          b.fetch([{ tp: partition.tp, fetchOffset: partition.log.logEndOffset, maxBytes: this.config.replicaFetchMaxBytes, leaderEpoch: epoch }], {
            replicaId: this.id,
            isolation: 'read_uncommitted',
            maxWaitMs: this.config.replicaFetchWaitMaxMs,
          }),
        )) as [FetchResponse]
        if (!current()) return
        if ('error' in response) {
          if (response.error.code !== 'OFFSET_OUT_OF_RANGE') throw response.error
          // We are behind the leader's log start (retention deleted what we lack): start over there.
          const start = await this.network.send(this.id, leader, (b) => b.listOffsets(partition.tp, 'earliest', 'read_uncommitted'))
          partition.log.truncateFullyAndStartAt(start)
          continue
        }
        partition.appendAsFollower(response.result)
      } catch {
        if (!current()) return
        await sleep(this.config.replicaFetchBackoffMs)
      }
    }
  }

  /**
   * KIP-101: "where did my latest epoch end in your log?" Everything after
   * that point in our log was never in the leader's log and must go.
   */
  async #truncateToLeader(partition: Partition, leader: number, epoch: number): Promise<void> {
    const latest = partition.log.latestEpoch
    if (latest < 0) return
    const answer = await this.network.send(this.id, leader, (b) => b.offsetsForLeaderEpoch(partition.tp, latest, epoch))
    const offset =
      answer.epoch < 0
        ? partition.highWatermark // the leader knows no epoch this old: fall back to the HW
        : Math.min(answer.endOffset, partition.log.endOffsetForEpoch(answer.epoch).endOffset)
    partition.truncateTo(offset)
  }

  // ── Requests ─────────────────────────────────────────────────────────

  /** Any broker answers from its own image. It may be a little behind; clients retry. */
  metadata(): ClusterMetadata {
    const brokers = [...this.image.brokers.keys()].filter((id) => this.image.isAlive(id))
    const topics = new Map([...this.image.topics].map(([name, topic]) => [name, [...topic.partitions]]))
    return { brokers, topics }
  }

  #partition(tp: TopicPartition): Partition {
    if (!this.image.partition(tp)) throw new KafkaError('UNKNOWN_TOPIC_OR_PARTITION', `Unknown partition ${tpKey(tp)}`)
    const partition = this.partitions.get(tpKey(tp))
    if (!partition) throw new KafkaError('NOT_LEADER_OR_FOLLOWER', `Broker ${this.id} has no replica of ${tpKey(tp)}`)
    return partition
  }

  /** The leader's partition, for coordinators writing to their own logs. */
  leaderPartition(tp: TopicPartition): Partition {
    const partition = this.#partition(tp)
    partition.assertLeader()
    return partition
  }

  async produce(tp: TopicPartition, batch: BatchInput, acks: Acks, timeoutMs: number): Promise<{ baseOffset: number }> {
    const partition = this.#partition(tp)
    if (acks === 0) {
      // Nobody waits for the answer, so nobody learns about a failure either.
      void partition.appendAsLeader(batch, 0, timeoutMs).catch(() => {})
      return { baseOffset: -1 }
    }
    return partition.appendAsLeader(batch, acks, timeoutMs)
  }

  /**
   * Reads several partitions. When none has data, waits up to `maxWaitMs`
   * for one to get some: the long poll. A follower's fetch is read once
   * right away even then, because the fetch offset it carries is how the
   * leader learns its progress.
   */
  async fetch(
    requests: readonly FetchRequest[],
    options: { replicaId?: number; isolation: IsolationLevel; maxWaitMs: number },
  ): Promise<FetchResponse[]> {
    const readAll = () =>
      requests.map((request): FetchResponse => {
        try {
          const result = this.#partition(request.tp).read({ ...request, ...options })
          return { tp: request.tp, result }
        } catch (error) {
          if (!(error instanceof KafkaError)) throw error
          return { tp: request.tp, error }
        }
      })
    const first = readAll()
    const ready = (responses: FetchResponse[]) => responses.some((r) => 'error' in r || r.result.batches.length > 0)
    if (ready(first) || options.maxWaitMs <= 0) return first
    const hasData = () =>
      !this.#running ||
      requests.some(({ tp, fetchOffset }) => {
        const partition = this.partitions.get(tpKey(tp))
        return !partition?.isLeader || partition.readLimit(options.replicaId, options.isolation) > fetchOffset
      })
    await this.purgatory.wait(hasData, options.maxWaitMs)
    return readAll()
  }

  /** ListOffsets: the log start, or the end a consumer may read up to. */
  listOffsets(tp: TopicPartition, spec: 'earliest' | 'latest', isolation: IsolationLevel): number {
    const partition = this.#partition(tp)
    partition.assertLeader()
    if (spec === 'earliest') return partition.log.logStartOffset
    return partition.readLimit(undefined, isolation)
  }

  offsetsForLeaderEpoch(tp: TopicPartition, epoch: number, currentLeaderEpoch: number): { epoch: number; endOffset: number } {
    const partition = this.#partition(tp)
    partition.assertLeader(currentLeaderEpoch)
    return partition.endOffsetForEpoch(epoch)
  }

  /** FindCoordinator: the leader of the internal partition the key hashes to. */
  findCoordinator(type: 'group' | 'transaction', key: string): number {
    const topic = this.image.topics.get(type === 'group' ? OFFSETS_TOPIC : TRANSACTION_TOPIC)
    if (!topic) throw new KafkaError('COORDINATOR_NOT_AVAILABLE')
    const state = topic.partitions[coordinatorPartition(key, topic.partitions.length)]!
    if (state.leader < 0 || !this.image.isAlive(state.leader)) throw new KafkaError('COORDINATOR_NOT_AVAILABLE')
    return state.leader
  }

  /** InitProducerId: a plain idempotent producer only needs a fresh id; a transactional one goes through its coordinator. */
  async initProducerId(transactionalId?: string, transactionTimeoutMs?: number): Promise<{ producerId: number; producerEpoch: number }> {
    if (transactionalId === undefined) {
      const producerId = await this.network.toController(this.id, (c) => c.allocateProducerId())
      return { producerId, producerEpoch: 0 }
    }
    return this.transactions.initProducerId(transactionalId, transactionTimeoutMs!)
  }

  /**
   * WriteTxnMarkers: the transaction coordinator closing a transaction on
   * one partition. The marker is a control batch, replicated like any other.
   */
  async writeTxnMarker(tp: TopicPartition, producerId: number, producerEpoch: number, type: ControlType): Promise<void> {
    const partition = this.leaderPartition(tp)
    try {
      await partition.appendAsLeader(
        {
          producerId,
          producerEpoch,
          baseSequence: NO_SEQUENCE,
          isTransactional: true,
          isControl: true,
          records: [{ key: type, value: null, timestamp: Date.now() }],
        },
        -1,
        this.config.requestTimeoutMs,
      )
    } catch (error) {
      // A newer epoch already wrote here: this producer's transaction was already closed.
      if (!hasCode(error, 'PRODUCER_FENCED', 'INVALID_PRODUCER_EPOCH')) throw error
    }
    if (tp.topic === OFFSETS_TOPIC) this.groups.onTxnMarker(tp.partition, producerId, type)
  }
}
