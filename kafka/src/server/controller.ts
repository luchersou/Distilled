/**
 * The controller: the one place where cluster decisions are made.
 *
 * Brokers store and serve data; they never decide among themselves who
 * leads a partition. The controller does, and it writes every decision as
 * a record in the metadata log, which brokers follow:
 *
 * - **Membership.** A broker registers, then heartbeats. One that stops
 *   heartbeating for `broker.session.timeout.ms` is *fenced*: it may lead
 *   nothing and is removed from every ISR.
 * - **Leader election.** When a leader is fenced, the next replica in the
 *   ISR becomes leader and the leader epoch goes up. Only an in-sync
 *   replica is eligible, because only it is known to have every committed
 *   record. With none left, the partition goes offline rather than lose
 *   data (unless `unclean.leader.election.enable` says otherwise).
 * - **ISR changes.** A leader asks to shrink or expand its ISR with
 *   AlterPartition. The controller checks that the request comes from the
 *   current leader and the current partition epoch, so a stale leader
 *   cannot rewrite the ISR.
 *
 * In Kafka the controller is a Raft quorum (usually three nodes). Here it
 * is a single node that never fails, so the model can focus on the brokers.
 */
import { DEFAULT_TOPIC_CONFIG, type TopicConfig } from '../log/log.ts'
import { KafkaError, type TopicPartition } from '../protocol.ts'
import { MetadataImage, type MetadataRecord, type PartitionState } from './metadata.ts'
import { Purgatory } from './purgatory.ts'

export interface ControllerConfig {
  /** Fence a broker after this long without a heartbeat (`broker.session.timeout.ms`). */
  readonly brokerSessionTimeoutMs: number
}

export const DEFAULT_CONTROLLER_CONFIG: ControllerConfig = { brokerSessionTimeoutMs: 9000 }

export class Controller {
  readonly log: MetadataRecord[] = []
  readonly image = new MetadataImage()
  readonly config: ControllerConfig
  readonly #purgatory = new Purgatory()
  readonly #lastHeartbeat = new Map<number, number>()
  readonly #timer: ReturnType<typeof setInterval>

  constructor(config: Partial<ControllerConfig> = {}) {
    this.config = { ...DEFAULT_CONTROLLER_CONFIG, ...config }
    this.#timer = setInterval(() => this.#fenceExpiredBrokers(), this.config.brokerSessionTimeoutMs / 4)
  }

  close(): void {
    clearInterval(this.#timer)
    this.#purgatory.abortAll()
  }

  #append(...records: MetadataRecord[]): number {
    for (const record of records) {
      this.log.push(record)
      this.image.apply(record)
    }
    this.#purgatory.checkAll()
    return this.log.length
  }

  /** Brokers long-poll the metadata log from the offset they have reached. */
  async fetchMetadata(fromOffset: number, maxWaitMs: number): Promise<MetadataRecord[]> {
    await this.#purgatory.wait(() => this.log.length > fromOffset, maxWaitMs)
    return this.log.slice(fromOffset)
  }

  // ── Membership ───────────────────────────────────────────────────────

  /**
   * A broker (re)starting. Its epoch is the offset of its registration
   * record, as in KRaft: a fresh incarnation always has a bigger one, so
   * heartbeats from an old incarnation are recognised and refused.
   */
  registerBroker(brokerId: number): number {
    const brokerEpoch = this.log.length
    if (this.image.isAlive(brokerId)) this.#fence(brokerId)
    this.#append({ type: 'RegisterBroker', brokerId, brokerEpoch })
    this.#lastHeartbeat.set(brokerId, Date.now())
    return brokerEpoch
  }

  /**
   * A heartbeat says "I am alive and I have read the metadata log up to
   * here". A fenced broker is unfenced once it has caught up with its own
   * registration: from then on it knows enough to lead.
   */
  heartbeat(brokerId: number, brokerEpoch: number, metadataOffset: number): { fenced: boolean } {
    const registration = this.image.brokers.get(brokerId)
    if (!registration || registration.brokerEpoch !== brokerEpoch) {
      throw new KafkaError('STALE_BROKER_EPOCH', `Broker ${brokerId} epoch ${brokerEpoch} is not current`)
    }
    this.#lastHeartbeat.set(brokerId, Date.now())
    if (registration.fenced && metadataOffset > brokerEpoch) this.#unfence(brokerId)
    return { fenced: this.image.brokers.get(brokerId)!.fenced }
  }

  /** A broker shutting down cleanly gives up its leaderships at once, instead of after the session timeout. */
  controlledShutdown(brokerId: number): void {
    if (this.image.isAlive(brokerId)) this.#fence(brokerId)
  }

  #fenceExpiredBrokers(): void {
    const now = Date.now()
    for (const [brokerId, registration] of this.image.brokers) {
      const last = this.#lastHeartbeat.get(brokerId) ?? 0
      if (!registration.fenced && now - last > this.config.brokerSessionTimeoutMs) this.#fence(brokerId)
    }
  }

  /** Fences a broker: out of every ISR, and new leaders for the partitions it led. */
  #fence(brokerId: number): void {
    const changes: MetadataRecord[] = [{ type: 'FenceBroker', brokerId }]
    this.image.apply(changes[0]!) // so elections below already see it as dead
    for (const state of this.image.partitions()) {
      if (!state.replicas.includes(brokerId)) continue
      // The ISR never becomes empty: its last member is the only one known to have everything.
      const isr = state.isr.length > 1 && state.isr.includes(brokerId) ? state.isr.filter((id) => id !== brokerId) : state.isr
      let leader = state.leader
      if (leader === brokerId) {
        leader = isr.find((id) => this.image.isAlive(id)) ?? -1
        if (leader === -1 && this.#topicConfig(state).uncleanLeaderElection) {
          const any = state.replicas.find((id) => this.image.isAlive(id))
          if (any !== undefined) {
            changes.push(this.#partitionChange(state, { leader: any, isr: [any] }))
            continue
          }
        }
      }
      if (leader !== state.leader || isr !== state.isr) changes.push(this.#partitionChange(state, { leader, isr }))
    }
    this.log.push(changes[0]!) // already applied above
    this.#append(...changes.slice(1))
  }

  /** An unfenced broker may revive partitions that went offline waiting for it. */
  #unfence(brokerId: number): void {
    const changes: MetadataRecord[] = [{ type: 'UnfenceBroker', brokerId }]
    for (const state of this.image.partitions()) {
      if (state.leader !== -1 || !state.replicas.includes(brokerId)) continue
      if (state.isr.includes(brokerId)) {
        changes.push(this.#partitionChange(state, { leader: brokerId, isr: state.isr }))
      } else if (this.#topicConfig(state).uncleanLeaderElection) {
        changes.push(this.#partitionChange(state, { leader: brokerId, isr: [brokerId] }))
      }
    }
    this.#append(...changes)
  }

  // ── Partitions ───────────────────────────────────────────────────────

  /**
   * AlterPartition: a leader proposes a new ISR. Refused unless it comes
   * from the current leader, in the current leader epoch, based on the
   * current partition epoch.
   */
  alterPartition(
    brokerId: number,
    brokerEpoch: number,
    request: TopicPartition & { leaderEpoch: number; partitionEpoch: number; isr: readonly number[] },
  ): PartitionState {
    const state = this.image.partition(request)
    if (!state) throw new KafkaError('UNKNOWN_TOPIC_OR_PARTITION')
    if (this.image.brokers.get(brokerId)?.brokerEpoch !== brokerEpoch) throw new KafkaError('STALE_BROKER_EPOCH')
    if (state.leader !== brokerId) throw new KafkaError('NOT_LEADER_OR_FOLLOWER')
    if (state.leaderEpoch !== request.leaderEpoch) throw new KafkaError('FENCED_LEADER_EPOCH')
    if (state.partitionEpoch !== request.partitionEpoch) throw new KafkaError('INVALID_UPDATE_VERSION')
    // A fenced broker may not join the ISR: it could be elected while it is down.
    const isr = request.isr.filter((id) => id === brokerId || this.image.isAlive(id) || state.isr.includes(id))
    const change = this.#partitionChange(state, { leader: state.leader, isr })
    this.#append(change)
    return change.state
  }

  /**
   * Creates a topic. Replicas are spread round-robin, each partition starting
   * one broker further, so leadership (the first replica) is spread as well.
   */
  createTopic(name: string, partitions: number, replicationFactor: number, overrides: Partial<TopicConfig> = {}): number {
    if (this.image.topics.has(name)) throw new KafkaError('TOPIC_ALREADY_EXISTS', `Topic ${name} already exists`)
    const brokers = [...this.image.brokers.keys()].filter((id) => this.image.isAlive(id)).sort((a, b) => a - b)
    if (replicationFactor < 1 || replicationFactor > brokers.length) {
      throw new KafkaError('INVALID_REPLICATION_FACTOR', `Replication factor ${replicationFactor} with ${brokers.length} live brokers`)
    }
    const records: MetadataRecord[] = [{ type: 'Topic', name, config: { ...DEFAULT_TOPIC_CONFIG, ...overrides } }]
    for (let partition = 0; partition < partitions; partition++) {
      const replicas = Array.from({ length: replicationFactor }, (_, i) => brokers[(partition + i) % brokers.length]!)
      records.push({
        type: 'Partition',
        state: { topic: name, partition, replicas, isr: replicas, leader: replicas[0]!, leaderEpoch: 0, partitionEpoch: 0 },
      })
    }
    return this.#append(...records)
  }

  /** Producer ids are unique in the cluster. Kafka hands them to brokers in blocks of 1000. */
  allocateProducerId(): number {
    const id = this.image.nextProducerId
    this.#append({ type: 'ProducerIds', nextProducerId: id + 1 })
    return id
  }

  #partitionChange(state: PartitionState, next: { leader: number; isr: readonly number[] }): MetadataRecord & { type: 'Partition' } {
    return {
      type: 'Partition',
      state: {
        ...state,
        leader: next.leader,
        isr: next.isr,
        leaderEpoch: next.leader !== state.leader ? state.leaderEpoch + 1 : state.leaderEpoch,
        partitionEpoch: state.partitionEpoch + 1,
      },
    }
  }

  #topicConfig(tp: TopicPartition): TopicConfig {
    return this.image.topics.get(tp.topic)!.config
  }
}
