/**
 * A whole cluster in one process: a controller, some brokers and the
 * network between them, plus the operator's tools (create a topic, crash a
 * broker, cut one off). Clients receive the cluster as their bootstrap.
 */
import type { TopicConfig } from '../log/log.ts'
import { tpKey } from '../protocol.ts'
import { Broker, OFFSETS_TOPIC, TRANSACTION_TOPIC, type BrokerConfig } from './broker.ts'
import { Controller, type ControllerConfig } from './controller.ts'
import type { PartitionState } from './metadata.ts'
import { Network } from './network.ts'

export interface ClusterOptions {
  readonly brokers?: number
  readonly controller?: Partial<ControllerConfig>
  readonly broker?: Partial<BrokerConfig>
  /** Partitions of `__consumer_offsets` (`offsets.topic.num.partitions`; 50 in Kafka). */
  readonly offsetsTopicPartitions?: number
  /** Partitions of `__transaction_state` (`transaction.state.log.num.partitions`; 50 in Kafka). */
  readonly transactionStatePartitions?: number
}

export interface ReplicaView {
  readonly brokerId: number
  readonly logEndOffset: number
  readonly highWatermark: number
}

export interface PartitionView extends PartitionState {
  readonly replicaStates: readonly ReplicaView[]
}

export class Cluster {
  readonly controller: Controller
  readonly network: Network
  readonly brokers: readonly Broker[]

  private constructor(options: ClusterOptions) {
    this.controller = new Controller(options.controller)
    this.network = new Network(this.controller)
    this.brokers = Array.from({ length: options.brokers ?? 3 }, (_, i) => new Broker(i + 1, this.network, options.broker))
  }

  /** Starts the brokers and creates the internal topics (compacted, like in Kafka). */
  static async start(options: ClusterOptions = {}): Promise<Cluster> {
    const cluster = new Cluster(options)
    await Promise.all(cluster.brokers.map((broker) => broker.start()))
    const internal: Partial<TopicConfig> = { cleanupPolicy: 'compact', minInsyncReplicas: Math.min(2, cluster.brokers.length) }
    await cluster.createTopic(OFFSETS_TOPIC, { partitions: options.offsetsTopicPartitions ?? 5, config: internal })
    await cluster.createTopic(TRANSACTION_TOPIC, { partitions: options.transactionStatePartitions ?? 5, config: internal })
    return cluster
  }

  /** The ids a client may contact first. */
  get bootstrap(): number[] {
    return this.brokers.map((broker) => broker.id)
  }

  broker(id: number): Broker {
    const broker = this.brokers.find((b) => b.id === id)
    if (!broker) throw new Error(`No broker ${id}`)
    return broker
  }

  /** Creates a topic and waits until every running broker knows about it. */
  async createTopic(
    name: string,
    options: { partitions?: number; replicationFactor?: number; config?: Partial<TopicConfig> } = {},
  ): Promise<void> {
    const offset = this.controller.createTopic(
      name,
      options.partitions ?? 1,
      options.replicationFactor ?? Math.min(3, this.brokers.length),
      options.config,
    )
    await this.#waitForMetadata(offset)
  }

  async #waitForMetadata(offset = this.controller.log.length): Promise<void> {
    await Promise.all(this.brokers.filter((b) => b.running).map((b) => b.waitForMetadata(offset)))
  }

  /** Kills a broker (or shuts it down cleanly). Its disk, the logs, is kept for a restart. */
  async stopBroker(id: number, options: { graceful?: boolean } = {}): Promise<void> {
    await this.broker(id).stop(options)
  }

  async startBroker(id: number): Promise<void> {
    await this.broker(id).start()
  }

  isolate(id: number): void {
    this.network.isolate(id)
  }

  heal(id: number): void {
    this.network.heal(id)
  }

  /** The controller's view of a topic, with each replica's log end and high watermark. */
  describe(topic: string): PartitionView[] {
    const partitions = this.controller.image.topics.get(topic)?.partitions ?? []
    return partitions.map((state) => ({
      ...state,
      replicaStates: state.replicas.map((brokerId) => {
        const log = this.broker(brokerId).logs.get(tpKey(state))
        const partition = this.broker(brokerId).partitions.get(tpKey(state))
        return { brokerId, logEndOffset: log?.logEndOffset ?? 0, highWatermark: partition?.highWatermark ?? 0 }
      }),
    }))
  }

  async close(): Promise<void> {
    for (const broker of this.brokers) await broker.stop()
    this.controller.close()
  }
}
