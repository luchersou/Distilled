/**
 * One broker's replica of a partition: a log, plus its role in replication.
 *
 * Replication in Kafka is *pull*: followers fetch from the leader exactly
 * like consumers do, asking for "everything from my log end offset". That
 * one number, sent with every fetch, tells the leader how far each follower
 * has come, and from it the leader derives everything else:
 *
 * - **High watermark (HW):** the smallest log end offset among the ISR.
 *   Records below it are on every in-sync replica: they are *committed*,
 *   they survive the loss of the leader, and only they are shown to
 *   consumers. acks=all means "answer once the HW has passed my batch".
 * - **ISR:** a follower that has not been caught up for
 *   `replica.lag.time.max.ms` is dropped from the ISR, so a slow replica
 *   cannot hold the HW (and every acks=all producer) back. It is added back
 *   once it reaches the HW again. Both changes go through the controller.
 * - **Divergence:** a follower that was leader once may have records the
 *   new leader never had (written with acks=1, never replicated). Before
 *   fetching from a new leader, it asks where its last epoch ended in the
 *   leader's log and truncates there (KIP-101). Without epochs, truncating
 *   to the HW could still lose or mismatch data.
 */
import type { Log } from '../log/log.ts'
import type { AbortedTxn } from '../log/producer-state.ts'
import { KafkaError, tpKey, type BatchInput, type RecordBatch, type TopicPartition } from '../protocol.ts'
import type { PartitionState } from './metadata.ts'
import type { Purgatory } from './purgatory.ts'

export type IsolationLevel = 'read_uncommitted' | 'read_committed'

/** acks: 0 = do not wait, 1 = the leader wrote it, -1 ("all") = the whole ISR has it. */
export type Acks = 0 | 1 | -1

export interface FetchResult {
  readonly batches: readonly RecordBatch[]
  readonly highWatermark: number
  readonly lastStableOffset: number
  readonly logStartOffset: number
  /** For read_committed: the transactions in the range that were aborted. */
  readonly abortedTransactions?: readonly AbortedTxn[]
}

interface FollowerState {
  logEndOffset: number
  lastCaughtUpTime: number
  lastFetchLeaderLogEndOffset: number
  lastFetchTime: number
}

/** How the partition reaches the controller to change its ISR. */
export type AlterPartition = (proposal: PartitionState) => Promise<PartitionState>

export class Partition {
  readonly tp: TopicPartition
  readonly log: Log
  readonly brokerId: number
  state: PartitionState
  highWatermark: number
  readonly #purgatory: Purgatory
  readonly #alterPartition: AlterPartition
  readonly #followers = new Map<number, FollowerState>()
  #isrChangeInFlight = false

  constructor(options: {
    state: PartitionState
    log: Log
    brokerId: number
    highWatermark: number
    purgatory: Purgatory
    alterPartition: AlterPartition
  }) {
    this.tp = { topic: options.state.topic, partition: options.state.partition }
    this.state = options.state
    this.log = options.log
    this.brokerId = options.brokerId
    this.highWatermark = Math.min(options.highWatermark, options.log.logEndOffset)
    this.#purgatory = options.purgatory
    this.#alterPartition = options.alterPartition
  }

  get isLeader(): boolean {
    return this.state.leader === this.brokerId
  }

  /** Below this, no transaction is still open: what read_committed consumers may see. */
  get lastStableOffset(): number {
    return Math.min(this.log.producerState.firstUnstableOffset() ?? Infinity, this.highWatermark)
  }

  // ── Role changes, driven by the metadata log ─────────────────────────

  becomeLeader(state: PartitionState): void {
    const newEpoch = !this.isLeader || state.leaderEpoch > this.state.leaderEpoch
    this.state = state
    if (newEpoch) {
      // Everything this epoch writes starts here; followers will truncate to it.
      this.log.assignEpochStartOffset(state.leaderEpoch, this.log.logEndOffset)
      this.#followers.clear()
      const now = Date.now()
      for (const id of state.replicas) {
        if (id !== this.brokerId) {
          // Followers start "caught up now" so the ISR is not shrunk before they had a chance to fetch.
          this.#followers.set(id, { logEndOffset: -1, lastCaughtUpTime: now, lastFetchLeaderLogEndOffset: -1, lastFetchTime: now })
        }
      }
    }
    this.#maybeIncrementHighWatermark()
  }

  /** Returns true when the leader epoch changed: the follower must check for divergence again. */
  becomeFollower(state: PartitionState): boolean {
    const changed = this.isLeader || state.leaderEpoch !== this.state.leaderEpoch
    this.state = state
    this.#followers.clear()
    this.#purgatory.checkAll() // acks=all waiters on the old leadership give up now
    return changed
  }

  // ── Leader side ──────────────────────────────────────────────────────

  assertLeader(leaderEpoch?: number): void {
    if (!this.isLeader) throw new KafkaError('NOT_LEADER_OR_FOLLOWER', `Broker ${this.brokerId} does not lead ${tpKey(this.tp)}`)
    if (leaderEpoch !== undefined && leaderEpoch < this.state.leaderEpoch) {
      throw new KafkaError('FENCED_LEADER_EPOCH', `Epoch ${leaderEpoch} is older than ${this.state.leaderEpoch}`)
    }
  }

  async appendAsLeader(input: BatchInput, acks: Acks, timeoutMs: number): Promise<{ baseOffset: number; lastOffset: number }> {
    this.assertLeader()
    const { minInsyncReplicas } = this.log.config
    if (acks === -1 && this.state.isr.length < minInsyncReplicas) {
      throw new KafkaError('NOT_ENOUGH_REPLICAS', `ISR ${this.state.isr} is smaller than min.insync.replicas=${minInsyncReplicas}`)
    }
    const epoch = this.state.leaderEpoch
    const result = this.log.appendAsLeader(input, epoch)
    this.#maybeIncrementHighWatermark()
    this.#purgatory.checkAll() // long-polling fetches have new data
    if (acks !== -1) return result

    const stillLeading = () => this.isLeader && this.state.leaderEpoch === epoch
    const replicated = await this.#purgatory.wait(() => this.highWatermark > result.lastOffset || !stillLeading(), timeoutMs)
    // Lost the leadership while waiting: the write may or may not survive. The producer retries.
    if (!stillLeading()) throw new KafkaError('NOT_LEADER_OR_FOLLOWER', `Lost leadership of ${tpKey(this.tp)} while waiting for replicas`)
    if (!replicated) throw new KafkaError('REQUEST_TIMED_OUT', `Replicas of ${tpKey(this.tp)} did not catch up in time`)
    return result
  }

  /** Where a read may go: a follower reads the whole log, a consumer only what is committed (or stable). */
  readLimit(replicaId: number | undefined, isolation: IsolationLevel): number {
    if (replicaId !== undefined) return this.log.logEndOffset
    return isolation === 'read_committed' ? this.lastStableOffset : this.highWatermark
  }

  read(options: {
    fetchOffset: number
    maxBytes: number
    replicaId?: number
    leaderEpoch?: number
    isolation: IsolationLevel
  }): FetchResult {
    this.assertLeader(options.leaderEpoch)
    if (options.replicaId !== undefined) this.#updateFollower(options.replicaId, options.fetchOffset)
    const { fetchOffset } = options
    if (fetchOffset < this.log.logStartOffset || fetchOffset > this.log.logEndOffset) {
      throw new KafkaError('OFFSET_OUT_OF_RANGE', `Offset ${fetchOffset} is outside [${this.log.logStartOffset}, ${this.log.logEndOffset}]`)
    }
    const limit = this.readLimit(options.replicaId, options.isolation)
    const batches = fetchOffset >= limit ? [] : this.log.read(fetchOffset, options.maxBytes, limit)
    return {
      batches,
      highWatermark: this.highWatermark,
      lastStableOffset: this.lastStableOffset,
      logStartOffset: this.log.logStartOffset,
      ...(options.isolation === 'read_committed' && {
        abortedTransactions: this.log.abortedTransactions(options.fetchOffset, limit),
      }),
    }
  }

  /** OffsetsForLeaderEpoch, answered by the leader to a follower checking for divergence. */
  endOffsetForEpoch(epoch: number): { epoch: number; endOffset: number } {
    this.assertLeader()
    return this.log.endOffsetForEpoch(epoch)
  }

  /**
   * A follower fetched from `fetchOffset`: everything before it is on its
   * log. It counts as caught up if it asked for the leader's log end, or
   * for at least what the log end was at its previous fetch (it is
   * keeping up, just not instantly). This is Kafka's exact rule.
   */
  #updateFollower(replicaId: number, fetchOffset: number): void {
    const follower = this.#followers.get(replicaId)
    if (!follower) return
    const now = Date.now()
    const leaderEnd = this.log.logEndOffset
    if (fetchOffset >= leaderEnd) follower.lastCaughtUpTime = now
    else if (fetchOffset >= follower.lastFetchLeaderLogEndOffset) follower.lastCaughtUpTime = follower.lastFetchTime
    follower.logEndOffset = fetchOffset
    follower.lastFetchLeaderLogEndOffset = leaderEnd
    follower.lastFetchTime = now

    const epochStart = this.log.epochs.at(-1)?.startOffset ?? 0
    if (!this.state.isr.includes(replicaId) && fetchOffset >= this.highWatermark && fetchOffset >= epochStart) {
      this.#proposeIsr([...this.state.isr, replicaId])
    }
    this.#maybeIncrementHighWatermark()
  }

  /** Called periodically: drops followers that stopped keeping up. */
  maybeShrinkIsr(now: number, maxLagMs: number): void {
    if (!this.isLeader) return
    const lagging = this.state.isr.filter((id) => {
      const follower = this.#followers.get(id)
      return id !== this.brokerId && follower !== undefined && now - follower.lastCaughtUpTime > maxLagMs
    })
    if (lagging.length > 0) this.#proposeIsr(this.state.isr.filter((id) => !lagging.includes(id)))
  }

  #proposeIsr(isr: number[]): void {
    if (this.#isrChangeInFlight) return
    this.#isrChangeInFlight = true
    const proposal = { ...this.state, isr }
    this.#alterPartition(proposal)
      .then((state) => {
        // Apply only if nothing moved meanwhile; the metadata log will carry it to the other brokers.
        if (this.isLeader && state.leaderEpoch === this.state.leaderEpoch && state.partitionEpoch > this.state.partitionEpoch) {
          this.state = state
          this.#maybeIncrementHighWatermark()
        }
      })
      .catch(() => {}) // stale or unreachable: the next fetch or check proposes again
      .finally(() => {
        this.#isrChangeInFlight = false
      })
  }

  /** Learns an ISR change from the metadata log (the controller may also shrink it, when it fences a broker). */
  updateState(state: PartitionState): void {
    if (state.partitionEpoch <= this.state.partitionEpoch) return
    this.state = state
    this.#maybeIncrementHighWatermark()
  }

  #maybeIncrementHighWatermark(): void {
    if (!this.isLeader) return
    const ends = this.state.isr.map((id) =>
      id === this.brokerId ? this.log.logEndOffset : (this.#followers.get(id)?.logEndOffset ?? -1),
    )
    const candidate = Math.min(...ends)
    if (candidate > this.highWatermark) {
      this.highWatermark = candidate
      this.#purgatory.checkAll()
    }
  }

  // ── Follower side ────────────────────────────────────────────────────

  /** Appends what the leader sent; the follower's HW is the leader's, capped at what it has. */
  appendAsFollower(result: FetchResult): void {
    this.log.appendAsFollower(result.batches)
    this.highWatermark = Math.min(result.highWatermark, this.log.logEndOffset)
  }

  /** Truncates to `offset` before fetching from a new leader. */
  truncateTo(offset: number): void {
    this.log.truncateTo(offset)
    this.highWatermark = Math.min(this.highWatermark, this.log.logEndOffset)
  }
}
