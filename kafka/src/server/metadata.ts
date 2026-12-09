/**
 * Cluster metadata, as a log of records.
 *
 * In KRaft mode (Kafka without ZooKeeper) the cluster's metadata is itself a
 * log, `__cluster_metadata`, written by the controller. Every broker reads
 * it and applies each record to an in-memory *image*: which brokers are
 * alive, which topics exist, and for every partition its replicas, its ISR
 * and its leader. A broker that restarts replays the log and arrives at
 * the same image. Kafka's design repeats this pattern everywhere: state is
 * a log, and anything else is a view of it.
 */
import type { TopicConfig } from '../log/log.ts'
import type { TopicPartition } from '../protocol.ts'

export interface PartitionState extends TopicPartition {
  /** Every broker that holds a copy. The first one is the preferred leader. */
  readonly replicas: readonly number[]
  /** In-sync replicas: the copies that have everything up to the high watermark. */
  readonly isr: readonly number[]
  /** -1 when no eligible replica is alive: the partition is offline. */
  readonly leader: number
  /** Bumped on every leader change; fences requests sent to an old leader. */
  readonly leaderEpoch: number
  /** Bumped on every change, ISR included; the version AlterPartition checks. */
  readonly partitionEpoch: number
}

export type MetadataRecord =
  | { readonly type: 'RegisterBroker'; readonly brokerId: number; readonly brokerEpoch: number }
  | { readonly type: 'FenceBroker'; readonly brokerId: number }
  | { readonly type: 'UnfenceBroker'; readonly brokerId: number }
  | { readonly type: 'Topic'; readonly name: string; readonly config: TopicConfig }
  | { readonly type: 'Partition'; readonly state: PartitionState }
  | { readonly type: 'ProducerIds'; readonly nextProducerId: number }

export interface BrokerRegistration {
  readonly brokerEpoch: number
  readonly fenced: boolean
}

export class MetadataImage {
  readonly brokers = new Map<number, BrokerRegistration>()
  readonly topics = new Map<string, { config: TopicConfig; partitions: PartitionState[] }>()
  nextProducerId = 0

  apply(record: MetadataRecord): void {
    switch (record.type) {
      case 'RegisterBroker':
        // A registered broker starts fenced: it may not lead until it has caught up.
        this.brokers.set(record.brokerId, { brokerEpoch: record.brokerEpoch, fenced: true })
        break
      case 'FenceBroker':
      case 'UnfenceBroker': {
        const broker = this.brokers.get(record.brokerId)!
        this.brokers.set(record.brokerId, { ...broker, fenced: record.type === 'FenceBroker' })
        break
      }
      case 'Topic':
        this.topics.set(record.name, { config: record.config, partitions: [] })
        break
      case 'Partition':
        this.topics.get(record.state.topic)!.partitions[record.state.partition] = record.state
        break
      case 'ProducerIds':
        this.nextProducerId = record.nextProducerId
        break
    }
  }

  partition(tp: TopicPartition): PartitionState | undefined {
    return this.topics.get(tp.topic)?.partitions[tp.partition]
  }

  *partitions(): Generator<PartitionState> {
    for (const topic of this.topics.values()) yield* topic.partitions
  }

  isAlive(brokerId: number): boolean {
    const broker = this.brokers.get(brokerId)
    return broker !== undefined && !broker.fenced
  }
}
