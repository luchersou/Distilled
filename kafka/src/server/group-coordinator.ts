/**
 * The group coordinator: consumer groups and their committed offsets.
 *
 * A consumer group shares the partitions of its topics among its members,
 * each partition to exactly one member. The coordinator does not choose who
 * gets what. It runs the *rebalance protocol* (the classic one, with
 * JoinGroup and SyncGroup), and one of the consumers, the leader, computes
 * the assignment:
 *
 *   Empty ──join──► PreparingRebalance ──everyone joined──► CompletingRebalance
 *                     ▲  (waits for every known member,       │ leader sends the
 *                     │   up to the rebalance timeout)        │ assignment (SyncGroup)
 *                     │                                       ▼
 *     a member joins, leaves or misses its heartbeats ◄──── Stable
 *
 * Every completed rebalance starts a new *generation*. Heartbeats and
 * commits carry the generation, so a consumer that slept through a
 * rebalance learns it with ILLEGAL_GENERATION and cannot commit offsets for
 * partitions that now belong to someone else.
 *
 * Its state lives in `__consumer_offsets`, a compacted topic. A commit is a
 * record keyed by (group, topic, partition), and the group's membership is
 * a record keyed by the group. The coordinator answers only after the record
 * is replicated, and a new coordinator rebuilds everything by reading the
 * partition. Offsets committed inside a transaction are written too, but
 * held back until the transaction's marker arrives.
 */
import { randomUUID } from 'node:crypto'
import {
  KafkaError,
  NO_PRODUCER_ID,
  NO_SEQUENCE,
  controlType,
  coordinatorPartition,
  deferred,
  hasCode,
  tpKey,
  type ControlType,
  type Deferred,
  type Record,
  type TopicPartition,
} from '../protocol.ts'
import { OFFSETS_TOPIC, type Broker } from './broker.ts'
import type { Partition } from './partition.ts'

export type GroupState = 'Empty' | 'PreparingRebalance' | 'CompletingRebalance' | 'Stable'

export interface CommittedOffset extends TopicPartition {
  readonly offset: number
  readonly metadata?: string
}

/** A protocol a member can run: the assignor's name and, as its metadata, the topics it subscribes to. */
export interface GroupProtocol {
  readonly name: string
  readonly subscription: readonly string[]
}

export interface JoinGroupRequest {
  readonly groupId: string
  /** Empty on the first join: the coordinator gives the member its id. */
  readonly memberId: string
  readonly clientId: string
  readonly sessionTimeoutMs: number
  readonly rebalanceTimeoutMs: number
  readonly protocols: readonly GroupProtocol[]
}

export interface JoinGroupResponse {
  readonly generationId: number
  readonly protocol: string
  readonly leaderId: string
  readonly memberId: string
  /** Only for the leader: every member and what it subscribes to. */
  readonly members: ReadonlyArray<{ memberId: string; subscription: readonly string[] }>
}

interface Member {
  readonly memberId: string
  clientId: string
  sessionTimeoutMs: number
  rebalanceTimeoutMs: number
  protocols: readonly GroupProtocol[]
  assignment: readonly TopicPartition[]
  join?: Deferred<JoinGroupResponse>
  sync?: Deferred<readonly TopicPartition[]>
  expiry?: ReturnType<typeof setTimeout>
}

interface Group {
  readonly groupId: string
  /** The partition of `__consumer_offsets` the group lives on. */
  readonly partition: number
  state: GroupState
  generationId: number
  protocol: string | undefined
  leaderId: string | undefined
  readonly members: Map<string, Member>
  readonly offsets: Map<string, CommittedOffset>
  /** Offsets committed by open transactions, by producer id: applied on COMMIT, dropped on ABORT. */
  readonly pendingTxnOffsets: Map<number, Map<string, CommittedOffset>>
  rebalanceTimer?: ReturnType<typeof setTimeout>
  /** An empty group's first rebalance waits a little for more members, to avoid one rebalance per joiner. */
  initialDelay: boolean
}

export interface GroupDescription {
  readonly state: GroupState
  readonly generationId: number
  readonly protocol: string | undefined
  readonly leaderId: string | undefined
  readonly members: ReadonlyArray<{ memberId: string; clientId: string; assignment: readonly TopicPartition[] }>
}

type StoredKey = { type: 'offset'; group: string; topic: string; partition: number } | { type: 'group'; group: string }

export class GroupCoordinator {
  readonly #broker: Broker
  readonly #groups = new Map<string, Group>()
  /** Partitions of `__consumer_offsets` this broker leads and has loaded, with the epoch it loaded. */
  readonly #loaded = new Map<number, number>()

  constructor(broker: Broker) {
    this.#broker = broker
  }

  // ── Following leadership of __consumer_offsets ──────────────────────

  /**
   * This broker now leads a partition of `__consumer_offsets`: replay it to
   * rebuild every group that lives there. Kafka loads in the background and
   * answers COORDINATOR_LOAD_IN_PROGRESS meanwhile; the model's logs are in
   * memory, so loading is immediate.
   */
  onElection(partition: Partition): void {
    const index = partition.tp.partition
    if (this.#loaded.get(index) === partition.state.leaderEpoch) return
    this.onResignation(index)
    for (const batch of partition.log.batches()) {
      if (batch.isControl) {
        this.#completeTxn(index, batch.producerId, controlType(batch))
        continue
      }
      for (const record of batch.records) this.#replay(index, record, batch.isTransactional ? batch.producerId : NO_PRODUCER_ID)
    }
    this.#loaded.set(index, partition.state.leaderEpoch)
    for (const group of this.#groups.values()) {
      if (group.partition === index) for (const member of group.members.values()) this.#scheduleExpiry(group, member)
    }
  }

  onResignation(index: number): void {
    this.#loaded.delete(index)
    for (const group of [...this.#groups.values()]) {
      if (group.partition !== index) continue
      clearTimeout(group.rebalanceTimer)
      for (const member of group.members.values()) {
        clearTimeout(member.expiry)
        member.join?.reject(new KafkaError('NOT_COORDINATOR'))
        member.sync?.reject(new KafkaError('NOT_COORDINATOR'))
      }
      this.#groups.delete(group.groupId)
    }
  }

  shutdown(): void {
    for (const index of [...this.#loaded.keys()]) this.onResignation(index)
  }

  #replay(index: number, record: Record, producerId: number): void {
    const key = JSON.parse(record.key!) as StoredKey
    const group = this.#getOrCreate(key.group, index)
    if (key.type === 'offset') {
      const tp = { topic: key.topic, partition: key.partition }
      const value = record.value === null ? undefined : { ...tp, ...(JSON.parse(record.value) as { offset: number; metadata?: string }) }
      if (producerId !== NO_PRODUCER_ID) {
        if (value) this.#pending(group, producerId).set(tpKey(tp), value)
      } else if (value) group.offsets.set(tpKey(tp), value)
      else group.offsets.delete(tpKey(tp))
      return
    }
    if (record.value === null) return
    const stored = JSON.parse(record.value) as {
      generationId: number
      protocol?: string
      leaderId?: string
      members: Array<Omit<Member, 'join' | 'sync' | 'expiry'>>
    }
    group.generationId = stored.generationId
    group.protocol = stored.protocol
    group.leaderId = stored.leaderId
    group.members.clear()
    for (const member of stored.members) group.members.set(member.memberId, { ...member })
    group.state = group.members.size > 0 ? 'Stable' : 'Empty'
  }

  /** A COMMIT or ABORT marker reached a partition of `__consumer_offsets`. */
  onTxnMarker(index: number, producerId: number, type: ControlType): void {
    this.#completeTxn(index, producerId, type)
  }

  #completeTxn(index: number, producerId: number, type: ControlType): void {
    for (const group of this.#groups.values()) {
      if (group.partition !== index) continue
      const pending = group.pendingTxnOffsets.get(producerId)
      if (!pending) continue
      group.pendingTxnOffsets.delete(producerId)
      if (type === 'COMMIT') for (const [key, offset] of pending) group.offsets.set(key, offset)
    }
  }

  // ── Finding a group ──────────────────────────────────────────────────

  #partitionOf(groupId: string): number {
    const topic = this.#broker.image.topics.get(OFFSETS_TOPIC)
    if (!topic) throw new KafkaError('COORDINATOR_NOT_AVAILABLE')
    return coordinatorPartition(groupId, topic.partitions.length)
  }

  #group(groupId: string): Group {
    const index = this.#partitionOf(groupId)
    if (!this.#loaded.has(index)) throw new KafkaError('NOT_COORDINATOR', `Broker ${this.#broker.id} is not the coordinator of ${groupId}`)
    return this.#getOrCreate(groupId, index)
  }

  #getOrCreate(groupId: string, index: number): Group {
    let group = this.#groups.get(groupId)
    if (!group) {
      group = {
        groupId,
        partition: index,
        state: 'Empty',
        generationId: 0,
        protocol: undefined,
        leaderId: undefined,
        members: new Map(),
        offsets: new Map(),
        pendingTxnOffsets: new Map(),
        initialDelay: false,
      }
      this.#groups.set(groupId, group)
    }
    return group
  }

  #member(group: Group, memberId: string, generationId?: number): Member {
    const member = group.members.get(memberId)
    if (!member) throw new KafkaError('UNKNOWN_MEMBER_ID', `Member ${memberId} is not in group ${group.groupId}`)
    if (generationId !== undefined && generationId !== group.generationId) {
      throw new KafkaError('ILLEGAL_GENERATION', `Generation ${generationId} of ${group.groupId} is over; it is ${group.generationId} now`)
    }
    return member
  }

  #pending(group: Group, producerId: number): Map<string, CommittedOffset> {
    let pending = group.pendingTxnOffsets.get(producerId)
    if (!pending) group.pendingTxnOffsets.set(producerId, (pending = new Map()))
    return pending
  }

  /** Writes records to the group's partition and waits until they are replicated. */
  async #write(group: Group, records: Record[], producer?: { producerId: number; producerEpoch: number }): Promise<void> {
    const partition = this.#broker.leaderPartition({ topic: OFFSETS_TOPIC, partition: group.partition })
    try {
      await partition.appendAsLeader(
        {
          producerId: producer?.producerId ?? NO_PRODUCER_ID,
          producerEpoch: producer?.producerEpoch ?? -1,
          baseSequence: NO_SEQUENCE,
          isTransactional: producer !== undefined,
          isControl: false,
          records,
        },
        -1,
        this.#broker.config.requestTimeoutMs,
      )
    } catch (error) {
      if (hasCode(error, 'NOT_LEADER_OR_FOLLOWER')) throw new KafkaError('NOT_COORDINATOR')
      if (hasCode(error, 'NOT_ENOUGH_REPLICAS', 'REQUEST_TIMED_OUT')) throw new KafkaError('COORDINATOR_NOT_AVAILABLE')
      throw error
    }
  }

  #groupRecord(group: Group): Record {
    const members = [...group.members.values()].map(({ memberId, clientId, sessionTimeoutMs, rebalanceTimeoutMs, protocols, assignment }) => ({
      memberId,
      clientId,
      sessionTimeoutMs,
      rebalanceTimeoutMs,
      protocols,
      assignment,
    }))
    const { generationId, protocol, leaderId } = group
    return {
      key: JSON.stringify({ type: 'group', group: group.groupId }),
      value: JSON.stringify({ generationId, protocol, leaderId, members }),
      timestamp: Date.now(),
    }
  }

  // ── The rebalance protocol ───────────────────────────────────────────

  joinGroup(request: JoinGroupRequest): Promise<JoinGroupResponse> {
    const group = this.#group(request.groupId)
    const others = [...group.members.values()].filter((m) => m.memberId !== request.memberId)
    if (others.length > 0 && !request.protocols.some((p) => others.every((m) => m.protocols.some((q) => q.name === p.name)))) {
      throw new KafkaError('INCONSISTENT_GROUP_PROTOCOL', `No assignor in common with the members of ${group.groupId}`)
    }
    let member: Member
    if (request.memberId === '') {
      member = { memberId: `${request.clientId}-${randomUUID()}`, clientId: request.clientId, sessionTimeoutMs: 0, rebalanceTimeoutMs: 0, protocols: [], assignment: [] }
      group.members.set(member.memberId, member)
    } else {
      member = this.#member(group, request.memberId)
    }
    Object.assign(member, {
      clientId: request.clientId,
      sessionTimeoutMs: request.sessionTimeoutMs,
      rebalanceTimeoutMs: request.rebalanceTimeoutMs,
      protocols: request.protocols,
    })
    member.join?.reject(new KafkaError('REBALANCE_IN_PROGRESS')) // replaced by this join
    const join = deferred<JoinGroupResponse>()
    member.join = join
    clearTimeout(member.expiry) // a member waiting in a join is not expired; the rebalance timeout applies
    if (group.state === 'PreparingRebalance') this.#maybeCompleteJoin(group)
    else this.#prepareRebalance(group)
    return join.promise
  }

  #prepareRebalance(group: Group): void {
    for (const member of group.members.values()) {
      member.sync?.reject(new KafkaError('REBALANCE_IN_PROGRESS'))
      member.sync = undefined
    }
    group.initialDelay = group.state === 'Empty'
    group.state = 'PreparingRebalance'
    clearTimeout(group.rebalanceTimer)
    const delay = group.initialDelay
      ? this.#broker.config.groupInitialRebalanceDelayMs
      : Math.max(0, ...[...group.members.values()].map((m) => m.rebalanceTimeoutMs))
    group.rebalanceTimer = setTimeout(() => {
      group.initialDelay = false
      this.#completeJoin(group)
    }, delay)
  }

  #maybeCompleteJoin(group: Group): void {
    if (group.state !== 'PreparingRebalance' || group.initialDelay) return
    if ([...group.members.values()].every((member) => member.join)) this.#completeJoin(group)
  }

  /** Everyone rejoined, or the rebalance timeout ran out: the members still missing are dropped. */
  #completeJoin(group: Group): void {
    if (group.state !== 'PreparingRebalance') return
    clearTimeout(group.rebalanceTimer)
    for (const member of [...group.members.values()]) {
      if (!member.join) {
        clearTimeout(member.expiry)
        group.members.delete(member.memberId)
      }
    }
    group.generationId++
    if (group.members.size === 0) {
      this.#becomeEmpty(group)
      return
    }
    const members = [...group.members.values()]
    // The first assignor of the first member that every member supports.
    group.protocol = members[0]!.protocols.find((p) => members.every((m) => m.protocols.some((q) => q.name === p.name)))!.name
    if (!group.leaderId || !group.members.has(group.leaderId)) group.leaderId = members[0]!.memberId
    group.state = 'CompletingRebalance'
    for (const member of members) {
      const join = member.join!
      member.join = undefined
      this.#scheduleExpiry(group, member)
      join.resolve({
        generationId: group.generationId,
        protocol: group.protocol,
        leaderId: group.leaderId,
        memberId: member.memberId,
        members:
          member.memberId === group.leaderId
            ? members.map((m) => ({ memberId: m.memberId, subscription: m.protocols.find((p) => p.name === group.protocol)!.subscription }))
            : [],
      })
    }
  }

  /**
   * SyncGroup: the leader brings the assignment, the others wait for it.
   * The assignment is written to the log before anyone gets it.
   */
  async syncGroup(
    groupId: string,
    generationId: number,
    memberId: string,
    assignments?: ReadonlyMap<string, readonly TopicPartition[]>,
  ): Promise<readonly TopicPartition[]> {
    const group = this.#group(groupId)
    const member = this.#member(group, memberId, generationId)
    if (group.state === 'PreparingRebalance') throw new KafkaError('REBALANCE_IN_PROGRESS')
    if (group.state === 'Stable') return member.assignment
    const sync = deferred<readonly TopicPartition[]>()
    member.sync = sync
    if (memberId === group.leaderId && assignments) {
      for (const m of group.members.values()) m.assignment = assignments.get(m.memberId) ?? []
      try {
        await this.#write(group, [this.#groupRecord(group)])
      } catch (error) {
        if (group.state === 'CompletingRebalance') this.#prepareRebalance(group)
        throw error
      }
      if (group.state === 'CompletingRebalance' && group.generationId === generationId) {
        group.state = 'Stable'
        for (const m of group.members.values()) {
          m.sync?.resolve(m.assignment)
          m.sync = undefined
        }
      }
    }
    return sync.promise
  }

  /** A heartbeat keeps the session alive, and is how a member learns a rebalance has begun. */
  heartbeat(groupId: string, memberId: string, generationId: number): void {
    const group = this.#group(groupId)
    const member = this.#member(group, memberId)
    this.#scheduleExpiry(group, member)
    if (group.state === 'PreparingRebalance') throw new KafkaError('REBALANCE_IN_PROGRESS')
    this.#member(group, memberId, generationId)
  }

  leaveGroup(groupId: string, memberId: string): void {
    const group = this.#group(groupId)
    this.#removeMember(group, this.#member(group, memberId))
  }

  #scheduleExpiry(group: Group, member: Member): void {
    clearTimeout(member.expiry)
    member.expiry = setTimeout(() => {
      if (!member.join && group.members.get(member.memberId) === member) this.#removeMember(group, member)
    }, member.sessionTimeoutMs)
  }

  #removeMember(group: Group, member: Member): void {
    clearTimeout(member.expiry)
    member.join?.reject(new KafkaError('UNKNOWN_MEMBER_ID'))
    member.sync?.reject(new KafkaError('UNKNOWN_MEMBER_ID'))
    group.members.delete(member.memberId)
    if (group.members.size === 0 && group.state !== 'PreparingRebalance') {
      group.generationId++
      this.#becomeEmpty(group)
    } else if (group.state === 'PreparingRebalance') {
      this.#maybeCompleteJoin(group)
    } else {
      this.#prepareRebalance(group)
    }
  }

  #becomeEmpty(group: Group): void {
    clearTimeout(group.rebalanceTimer)
    group.state = 'Empty'
    group.protocol = undefined
    group.leaderId = undefined
    this.#write(group, [this.#groupRecord(group)]).catch(() => {})
  }

  describeGroup(groupId: string): GroupDescription {
    const group = this.#group(groupId)
    const members = [...group.members.values()].map(({ memberId, clientId, assignment }) => ({ memberId, clientId, assignment }))
    return { state: group.state, generationId: group.generationId, protocol: group.protocol, leaderId: group.leaderId, members }
  }

  // ── Offsets ──────────────────────────────────────────────────────────

  /**
   * OffsetCommit. A member commits with its generation, so a member that
   * lost its partitions in a rebalance it missed cannot overwrite the
   * new owner's progress. A consumer without a group membership (one using
   * `assign()`) commits with generation -1, allowed only if the group has no members.
   */
  async commitOffsets(groupId: string, generationId: number, memberId: string, offsets: readonly CommittedOffset[]): Promise<void> {
    const group = this.#group(groupId)
    if (generationId < 0 && memberId === '') {
      if (group.members.size > 0) throw new KafkaError('UNKNOWN_MEMBER_ID', `Group ${groupId} has members; commit as one of them`)
    } else {
      this.#member(group, memberId, generationId)
      if (group.state === 'CompletingRebalance') throw new KafkaError('REBALANCE_IN_PROGRESS')
    }
    await this.#write(group, offsets.map((offset) => this.#offsetRecord(group, offset)))
    for (const offset of offsets) group.offsets.set(tpKey(offset), offset)
  }

  /**
   * TxnOffsetCommit: offsets written as part of a transaction. They are in
   * the log already, but become the group's offsets only when the
   * transaction commits (and vanish if it aborts). That is how
   * read-process-write is exactly once: output and input progress commit
   * together.
   */
  async txnCommitOffsets(
    groupId: string,
    producer: { producerId: number; producerEpoch: number },
    member: { memberId: string; generationId: number } | undefined,
    offsets: readonly CommittedOffset[],
  ): Promise<void> {
    const group = this.#group(groupId)
    if (member && member.generationId >= 0) this.#member(group, member.memberId, member.generationId)
    await this.#write(group, offsets.map((offset) => this.#offsetRecord(group, offset)), producer)
    const pending = this.#pending(group, producer.producerId)
    for (const offset of offsets) pending.set(tpKey(offset), offset)
  }

  #offsetRecord(group: Group, { topic, partition, offset, metadata }: CommittedOffset): Record {
    return {
      key: JSON.stringify({ type: 'offset', group: group.groupId, topic, partition }),
      value: JSON.stringify({ offset, ...(metadata !== undefined && { metadata }) }),
      timestamp: Date.now(),
    }
  }

  /**
   * OffsetFetch. With `requireStable` (sent by read_committed consumers), a
   * partition with a pending transactional commit answers
   * UNSTABLE_OFFSET_COMMIT: the consumer retries rather than start from an
   * offset that is about to change.
   */
  fetchOffsets(groupId: string, partitions: readonly TopicPartition[], requireStable: boolean): Map<string, number> {
    const group = this.#group(groupId)
    const result = new Map<string, number>()
    for (const tp of partitions) {
      const key = tpKey(tp)
      if (requireStable && [...group.pendingTxnOffsets.values()].some((pending) => pending.has(key))) {
        throw new KafkaError('UNSTABLE_OFFSET_COMMIT', `A transaction has a pending offset for ${key}`)
      }
      result.set(key, group.offsets.get(key)?.offset ?? -1)
    }
    return result
  }
}
