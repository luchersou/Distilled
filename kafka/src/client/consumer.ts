/**
 * The consumer: group membership, fetching, and positions.
 *
 * A consumer is mostly bookkeeping. The broker does not track what a
 * consumer has read. The consumer keeps a *position* per partition, the
 * next offset it will fetch, and asks for "batches from offset N". That is
 * why reading is cheap for the broker, and why replaying is just a seek.
 * The group stores positions durably as *committed offsets*, so that
 * whoever gets the partition next, after a restart or a rebalance, starts
 * where the last owner stopped.
 *
 * Delivery semantics come from when you commit. Commit after processing:
 * at least once (a crash in between reprocesses). Commit before: at most
 * once. Commit inside the producer's transaction, together with the
 * output: exactly once.
 *
 * Inside `poll()`:
 *
 *   ensure group membership (JoinGroup → leader assigns → SyncGroup)
 *   → find a position for every assigned partition (committed offset, or the reset policy)
 *   → return buffered records, if any
 *   → otherwise send fetches (one per leader, long-polling) and wait for one to come back
 *
 * Heartbeats run on a timer beside poll(). A heartbeat that answers
 * REBALANCE_IN_PROGRESS makes the next poll rejoin. Rejoining is *eager*,
 * as in the classic protocol: the consumer gives up all its partitions
 * first, then gets a new set.
 */
import type { AbortedTxn } from '../log/producer-state.ts'
import {
  KafkaError,
  controlType,
  deferred,
  hasCode,
  isRetriable,
  sleep,
  tpKey,
  type Deferred,
  type Header,
  type RecordBatch,
  type TopicPartition,
} from '../protocol.ts'
import type { Broker } from '../server/broker.ts'
import type { CommittedOffset } from '../server/group-coordinator.ts'
import type { FetchResult, IsolationLevel } from '../server/partition.ts'
import { RangeAssignor, type Assignor } from './assignors.ts'
import { ClientMetadata, withRetries, type Connection } from './metadata.ts'
import type { ConsumerGroupMetadata } from './producer.ts'

export interface ConsumerConfig {
  readonly groupId?: string
  readonly clientId: string
  /** read_committed: only records of committed transactions, and never past the last stable offset. */
  readonly isolationLevel: IsolationLevel
  /** Where to start when the group has no committed offset (`auto.offset.reset`). */
  readonly autoOffsetReset: 'earliest' | 'latest' | 'none'
  readonly enableAutoCommit: boolean
  readonly autoCommitIntervalMs: number
  /** The coordinator drops a member that sends no heartbeat for this long (`session.timeout.ms`). */
  readonly sessionTimeoutMs: number
  readonly heartbeatIntervalMs: number
  /** How long a rebalance waits for members to rejoin (`max.poll.interval.ms` in the Java client). */
  readonly rebalanceTimeoutMs: number
  readonly maxPollRecords: number
  /** How long a fetch waits on the broker for data (`fetch.max.wait.ms`). */
  readonly fetchMaxWaitMs: number
  readonly maxPartitionFetchBytes: number
  /** Assignors this member supports, preferred first (`partition.assignment.strategy`). */
  readonly assignors: readonly Assignor[]
  readonly retryBackoffMs: number
  readonly requestTimeoutMs: number
}

export const DEFAULT_CONSUMER_CONFIG: ConsumerConfig = {
  clientId: 'consumer',
  isolationLevel: 'read_uncommitted',
  autoOffsetReset: 'latest',
  enableAutoCommit: true,
  autoCommitIntervalMs: 5000,
  sessionTimeoutMs: 45_000,
  heartbeatIntervalMs: 3000,
  rebalanceTimeoutMs: 300_000,
  maxPollRecords: 500,
  fetchMaxWaitMs: 500,
  maxPartitionFetchBytes: 1024 * 1024,
  assignors: [RangeAssignor],
  retryBackoffMs: 100,
  requestTimeoutMs: 30_000,
}

export interface ConsumerRecord extends TopicPartition {
  readonly offset: number
  readonly key: string | null
  readonly value: string | null
  readonly timestamp: number
  readonly headers: readonly Header[]
}

export interface RebalanceListener {
  /** Before giving partitions up: the last chance to commit their offsets. */
  onPartitionsRevoked?(partitions: readonly TopicPartition[]): void | Promise<void>
  onPartitionsAssigned?(partitions: readonly TopicPartition[]): void | Promise<void>
}

/**
 * One fetched partition, consumed record by record across polls. This is
 * where read_committed filtering happens, as in the Java client: the
 * broker sends the aborted transactions of the range, and the consumer
 * skips their batches until it passes their ABORT marker.
 */
class CompletedFetch {
  readonly tp: TopicPartition
  /** The position this fetch continues from; if the consumer's position moved elsewhere, the fetch is stale. */
  position: number
  readonly #batches: readonly RecordBatch[]
  readonly #isolation: IsolationLevel
  readonly #aborted: AbortedTxn[]
  readonly #abortedProducers = new Set<number>()
  #batch = 0
  #record = 0

  constructor(tp: TopicPartition, fetchOffset: number, result: FetchResult, isolation: IsolationLevel) {
    this.tp = tp
    this.position = fetchOffset
    this.#batches = result.batches
    this.#isolation = isolation
    this.#aborted = [...(result.abortedTransactions ?? [])].sort((a, b) => a.firstOffset - b.firstOffset)
  }

  get done(): boolean {
    return this.#batch >= this.#batches.length
  }

  take(max: number): ConsumerRecord[] {
    const out: ConsumerRecord[] = []
    while (!this.done && out.length < max) {
      const batch = this.#batches[this.#batch]!
      if (this.#record === 0 && this.#skip(batch)) {
        this.position = Math.max(this.position, batch.lastOffset + 1)
        this.#batch++
        continue
      }
      for (; this.#record < batch.records.length && out.length < max; this.#record++) {
        const record = batch.records[this.#record]!
        if (record.offset < this.position) continue // the batch started before our position
        out.push({ ...this.tp, offset: record.offset, key: record.key, value: record.value, timestamp: record.timestamp, headers: record.headers ?? [] })
        this.position = record.offset + 1
      }
      if (this.#record >= batch.records.length) {
        // Past the batch, even past records compaction removed from it.
        this.position = Math.max(this.position, batch.lastOffset + 1)
        this.#batch++
        this.#record = 0
      }
    }
    return out
  }

  /** Control batches are never shown; with read_committed, neither are batches of aborted transactions. */
  #skip(batch: RecordBatch): boolean {
    if (this.#isolation === 'read_committed') {
      while (this.#aborted.length > 0 && this.#aborted[0]!.firstOffset <= batch.lastOffset) {
        this.#abortedProducers.add(this.#aborted.shift()!.producerId)
      }
      if (batch.isControl) {
        if (controlType(batch) === 'ABORT') this.#abortedProducers.delete(batch.producerId)
        return true
      }
      if (batch.isTransactional && this.#abortedProducers.has(batch.producerId)) return true
    }
    return batch.isControl
  }
}

export class Consumer {
  readonly config: ConsumerConfig
  readonly #metadata: ClientMetadata
  #subscription: readonly string[] | undefined
  #listener: RebalanceListener = {}
  #assignment: TopicPartition[] = []
  readonly #positions = new Map<string, number>()
  #buffer: CompletedFetch[] = []
  readonly #fetching = new Map<number, Promise<void>>()
  #wake: Deferred<void> | undefined
  #memberId = ''
  #generationId = -1
  #rejoin = true
  #heartbeatTimer: ReturnType<typeof setInterval> | undefined
  #lastAutoCommit = Date.now()
  #closed = false

  constructor(connection: Connection, config: Partial<ConsumerConfig> = {}) {
    this.config = { ...DEFAULT_CONSUMER_CONFIG, ...config }
    this.#metadata = new ClientMetadata(connection, this.config.retryBackoffMs)
  }

  // ── Subscription and assignment ──────────────────────────────────────

  /** Join the group: the coordinator and the group's leader decide which partitions this consumer gets. */
  subscribe(topics: readonly string[], listener: RebalanceListener = {}): void {
    if (this.config.groupId === undefined) throw new Error('subscribe() needs a groupId')
    this.#subscription = topics
    this.#listener = listener
    this.#rejoin = true
  }

  /** Pick partitions by hand, outside any group membership. */
  assign(partitions: readonly TopicPartition[]): void {
    this.#subscription = undefined
    this.#assignment = [...partitions]
    for (const key of this.#positions.keys()) if (!partitions.some((tp) => tpKey(tp) === key)) this.#positions.delete(key)
  }

  assignment(): readonly TopicPartition[] {
    return this.#assignment
  }

  groupMetadata(): ConsumerGroupMetadata {
    return { groupId: this.config.groupId ?? '', memberId: this.#memberId, generationId: this.#generationId }
  }

  position(tp: TopicPartition): number | undefined {
    return this.#positions.get(tpKey(tp))
  }

  /** Moves the position. The next poll fetches from there: replaying is this cheap. */
  seek(tp: TopicPartition, offset: number): void {
    this.#positions.set(tpKey(tp), offset)
    this.#buffer = this.#buffer.filter((fetch) => tpKey(fetch.tp) !== tpKey(tp))
  }

  // ── Polling ──────────────────────────────────────────────────────────

  async poll(timeoutMs: number): Promise<ConsumerRecord[]> {
    if (this.#closed) throw new Error('Consumer is closed')
    const deadline = Date.now() + timeoutMs
    for (;;) {
      if (this.#subscription) await this.#ensureActiveGroup()
      this.#maybeAutoCommit()
      await this.#ensurePositions()
      const records = this.#drainBuffer()
      if (records.length > 0) return records
      await this.#sendFetches()
      const remaining = deadline - Date.now()
      if (remaining <= 0) return []
      await this.#waitForWake(remaining)
    }
  }

  #drainBuffer(): ConsumerRecord[] {
    const out: ConsumerRecord[] = []
    while (this.#buffer.length > 0 && out.length < this.config.maxPollRecords) {
      const fetch = this.#buffer[0]!
      const key = tpKey(fetch.tp)
      if (this.#positions.get(key) !== fetch.position || !this.#isAssigned(fetch.tp)) {
        this.#buffer.shift() // stale: a seek, a reset or a rebalance happened since it was fetched
        continue
      }
      out.push(...fetch.take(this.config.maxPollRecords - out.length))
      this.#positions.set(key, fetch.position)
      if (fetch.done) this.#buffer.shift()
    }
    return out
  }

  #isAssigned(tp: TopicPartition): boolean {
    return this.#assignment.some((a) => tpKey(a) === tpKey(tp))
  }

  /** One fetch per leader at a time, for all its partitions that have a position and nothing buffered. */
  async #sendFetches(): Promise<void> {
    const byLeader = new Map<number, TopicPartition[]>()
    const buffered = new Set(this.#buffer.map((fetch) => tpKey(fetch.tp)))
    for (const tp of this.#assignment) {
      if (!this.#positions.has(tpKey(tp)) || buffered.has(tpKey(tp))) continue
      const leader = await this.#metadata.leader(tp).catch(() => -1)
      if (leader < 0) continue
      if (!byLeader.has(leader)) byLeader.set(leader, [])
      byLeader.get(leader)!.push(tp)
    }
    for (const [leader, tps] of byLeader) {
      if (this.#fetching.has(leader)) continue
      const fetch = this.#fetchFrom(leader, tps).finally(() => {
        this.#fetching.delete(leader)
        this.#wake?.resolve()
      })
      this.#fetching.set(leader, fetch)
    }
  }

  async #fetchFrom(leader: number, tps: TopicPartition[]): Promise<void> {
    const offsets = new Map(tps.map((tp) => [tpKey(tp), this.#positions.get(tpKey(tp))!]))
    try {
      const responses = await this.#metadata.send(leader, (b) =>
        b.fetch(
          tps.map((tp) => ({ tp, fetchOffset: offsets.get(tpKey(tp))!, maxBytes: this.config.maxPartitionFetchBytes })),
          { isolation: this.config.isolationLevel, maxWaitMs: this.config.fetchMaxWaitMs },
        ),
      )
      for (const response of responses) {
        const key = tpKey(response.tp)
        if ('error' in response) {
          if (response.error.code === 'OFFSET_OUT_OF_RANGE' && this.#positions.get(key) === offsets.get(key)) {
            this.#positions.delete(key) // reset by the policy on the next poll
          } else {
            this.#metadata.invalidate()
          }
          continue
        }
        if (response.result.batches.length > 0) {
          this.#buffer.push(new CompletedFetch(response.tp, offsets.get(key)!, response.result, this.config.isolationLevel))
        }
      }
    } catch {
      this.#metadata.invalidate()
      await sleep(this.config.retryBackoffMs)
    }
  }

  async #waitForWake(ms: number): Promise<void> {
    const wake = deferred()
    this.#wake = wake
    const timer = setTimeout(() => wake.resolve(), ms)
    await wake.promise
    clearTimeout(timer)
  }

  /**
   * Every assigned partition needs a position before it can be fetched:
   * the group's committed offset, or else the reset policy.
   */
  async #ensurePositions(): Promise<void> {
    const missing = this.#assignment.filter((tp) => !this.#positions.has(tpKey(tp)))
    if (missing.length === 0) return
    const committed = this.config.groupId === undefined ? new Map<string, number>() : await this.committed(missing)
    for (const tp of missing) {
      const offset = committed.get(tpKey(tp)) ?? -1
      if (offset >= 0) {
        this.#positions.set(tpKey(tp), offset)
        continue
      }
      if (this.config.autoOffsetReset === 'none') throw new KafkaError('OFFSET_OUT_OF_RANGE', `No committed offset for ${tpKey(tp)}`)
      const spec = this.config.autoOffsetReset
      const start = await this.#withRetries(() => this.#metadata.toLeader(tp, (b) => b.listOffsets(tp, spec, this.config.isolationLevel)))
      this.#positions.set(tpKey(tp), start)
    }
  }

  #withRetries<T>(fn: () => Promise<T>): Promise<T> {
    return withRetries(fn, { deadline: Date.now() + this.config.requestTimeoutMs, backoffMs: this.config.retryBackoffMs })
  }

  // ── Group membership ─────────────────────────────────────────────────

  #toCoordinator<T>(call: (broker: Broker) => T | Promise<T>): Promise<T> {
    return this.#metadata.toCoordinator('group', this.config.groupId!, call, this.config.requestTimeoutMs)
  }

  async #ensureActiveGroup(): Promise<void> {
    while (this.#rejoin && !this.#closed) {
      await this.#revokeAll()
      try {
        await this.#joinAndSync()
        this.#rejoin = false
      } catch (error) {
        if (hasCode(error, 'UNKNOWN_MEMBER_ID')) this.#memberId = ''
        if (!hasCode(error, 'UNKNOWN_MEMBER_ID', 'ILLEGAL_GENERATION', 'REBALANCE_IN_PROGRESS') && !isRetriable(error)) throw error
        await sleep(this.config.retryBackoffMs)
      }
    }
  }

  /** Eager rebalancing: before rejoining, commit and give up everything. */
  async #revokeAll(): Promise<void> {
    if (this.#assignment.length === 0) return
    if (this.config.enableAutoCommit && this.#generationId >= 0) await this.commitSync().catch(() => {})
    await this.#listener.onPartitionsRevoked?.(this.#assignment)
    this.#assignment = []
    this.#positions.clear()
    this.#buffer = []
  }

  async #joinAndSync(): Promise<void> {
    const groupId = this.config.groupId!
    const topics = this.#subscription!
    const join = await this.#toCoordinator((b) =>
      b.groups.joinGroup({
        groupId,
        memberId: this.#memberId,
        clientId: this.config.clientId,
        sessionTimeoutMs: this.config.sessionTimeoutMs,
        rebalanceTimeoutMs: this.config.rebalanceTimeoutMs,
        protocols: this.config.assignors.map((assignor) => ({ name: assignor.name, subscription: topics })),
      }),
    )
    this.#memberId = join.memberId
    this.#generationId = join.generationId
    this.#startHeartbeats()

    let assignments: Map<string, TopicPartition[]> | undefined
    if (join.leaderId === join.memberId) {
      // This consumer is the leader: it computes everyone's assignment.
      const assignor = this.config.assignors.find((a) => a.name === join.protocol)!
      const partitionsPerTopic = new Map<string, number>()
      await this.#metadata.refresh()
      for (const topic of new Set(join.members.flatMap((m) => m.subscription))) {
        const partitions = await this.#metadata.partitions(topic).catch(() => [])
        if (partitions.length > 0) partitionsPerTopic.set(topic, partitions.length)
      }
      assignments = assignor.assign(partitionsPerTopic, join.members)
    }
    const assignment = await this.#toCoordinator((b) => b.groups.syncGroup(groupId, join.generationId, join.memberId, assignments))
    this.#assignment = [...assignment]
    await this.#listener.onPartitionsAssigned?.(this.#assignment)
  }

  #startHeartbeats(): void {
    if (this.#heartbeatTimer) return
    this.#heartbeatTimer = setInterval(() => void this.#heartbeat(), this.config.heartbeatIntervalMs)
  }

  async #heartbeat(): Promise<void> {
    if (this.#generationId < 0 || this.#closed) return
    const groupId = this.config.groupId!
    try {
      await this.#metadata.toCoordinator('group', groupId, (b) => b.groups.heartbeat(groupId, this.#memberId, this.#generationId), 0)
    } catch (error) {
      if (hasCode(error, 'REBALANCE_IN_PROGRESS', 'ILLEGAL_GENERATION', 'UNKNOWN_MEMBER_ID')) {
        if (hasCode(error, 'UNKNOWN_MEMBER_ID')) this.#memberId = ''
        this.#rejoin = true
        this.#wake?.resolve() // a poll waiting for data goes and rejoins
      }
    }
  }

  // ── Committing ───────────────────────────────────────────────────────

  /** The offsets to commit for what poll() has returned so far: the current positions. */
  currentOffsets(): CommittedOffset[] {
    return this.#assignment.flatMap((tp) => {
      const offset = this.#positions.get(tpKey(tp))
      return offset === undefined ? [] : [{ ...tp, offset }]
    })
  }

  /**
   * Commits offsets (by default, the current positions). Fails with
   * ILLEGAL_GENERATION or UNKNOWN_MEMBER_ID if a rebalance took the
   * partitions away: Kafka's CommitFailedException.
   */
  async commitSync(offsets: readonly CommittedOffset[] = this.currentOffsets()): Promise<void> {
    const groupId = this.config.groupId
    if (groupId === undefined) throw new Error('commitSync() needs a groupId')
    if (offsets.length === 0) return
    const member = this.#subscription ? { generationId: this.#generationId, memberId: this.#memberId } : { generationId: -1, memberId: '' }
    try {
      await this.#toCoordinator((b) => b.groups.commitOffsets(groupId, member.generationId, member.memberId, offsets))
      this.#lastAutoCommit = Date.now()
    } catch (error) {
      if (hasCode(error, 'ILLEGAL_GENERATION', 'UNKNOWN_MEMBER_ID', 'REBALANCE_IN_PROGRESS')) this.#rejoin = true
      throw error
    }
  }

  #maybeAutoCommit(): void {
    if (!this.config.enableAutoCommit || this.config.groupId === undefined) return
    if (Date.now() - this.#lastAutoCommit < this.config.autoCommitIntervalMs) return
    this.#lastAutoCommit = Date.now()
    void this.commitSync().catch(() => {})
  }

  /** The group's committed offsets (-1 when none). read_committed consumers wait for pending transactional commits. */
  async committed(partitions: readonly TopicPartition[]): Promise<Map<string, number>> {
    const groupId = this.config.groupId!
    const requireStable = this.config.isolationLevel === 'read_committed'
    return this.#toCoordinator((b) => b.groups.fetchOffsets(groupId, partitions, requireStable))
  }

  /** Commits (with auto-commit), leaves the group so it rebalances at once, and stops. */
  async close(): Promise<void> {
    if (this.#closed) return
    if (this.config.enableAutoCommit && this.config.groupId !== undefined && this.#generationId >= 0) {
      await this.commitSync().catch(() => {})
    }
    this.#closed = true
    clearInterval(this.#heartbeatTimer)
    this.#wake?.resolve()
    if (this.#subscription && this.#memberId !== '') {
      const groupId = this.config.groupId!
      await this.#metadata.toCoordinator('group', groupId, (b) => b.groups.leaveGroup(groupId, this.#memberId), 0).catch(() => {})
    }
  }
}
