/**
 * What a client knows about the cluster, and how it talks to it.
 *
 * A client starts from a bootstrap list, asks any broker for metadata, and
 * from then on talks to each partition's leader directly. The cache goes
 * stale whenever leadership moves. Kafka does not try to prevent that: the
 * old leader answers NOT_LEADER_OR_FOLLOWER (or does not answer at all),
 * the client refreshes and retries. Coordinators are found the same way,
 * with FindCoordinator, and forgotten on NOT_COORDINATOR.
 */
import { KafkaError, hasCode, isRetriable, sleep, type TopicPartition } from '../protocol.ts'
import type { Broker } from '../server/broker.ts'
import type { PartitionState } from '../server/metadata.ts'
import type { Network } from '../server/network.ts'

/** What a client needs to connect: the network and the brokers to bootstrap from. `Cluster` is one. */
export interface Connection {
  readonly network: Network
  readonly bootstrap: readonly number[]
}

export type CoordinatorType = 'group' | 'transaction'

/** Retries `fn` while it fails with a retriable error, until `deadline` (a timestamp). */
export async function withRetries<T>(fn: () => Promise<T>, options: { deadline: number; backoffMs: number }): Promise<T> {
  for (;;) {
    try {
      return await fn()
    } catch (error) {
      if (!isRetriable(error) || Date.now() + options.backoffMs > options.deadline) throw error
      await sleep(options.backoffMs)
    }
  }
}

export class ClientMetadata {
  readonly #connection: Connection
  readonly #backoffMs: number
  #topics = new Map<string, readonly PartitionState[]>()
  #brokers: readonly number[] = []
  #stale = true
  readonly #coordinators = new Map<string, number>()

  constructor(connection: Connection, retryBackoffMs: number) {
    this.#connection = connection
    this.#backoffMs = retryBackoffMs
  }

  /** One request to one broker. */
  send<T>(brokerId: number, call: (broker: Broker) => T | Promise<T>): Promise<T> {
    return this.#connection.network.send('client', brokerId, call)
  }

  /** Asks the brokers it knows, then the bootstrap list, until one answers. */
  async refresh(): Promise<void> {
    const candidates = [...new Set([...this.#brokers, ...this.#connection.bootstrap])]
    for (const id of candidates) {
      try {
        const metadata = await this.send(id, (b) => b.metadata())
        this.#topics = new Map(metadata.topics)
        this.#brokers = metadata.brokers
        this.#stale = false
        return
      } catch {
        // try the next one
      }
    }
    throw new KafkaError('NETWORK_EXCEPTION', 'No broker could be reached')
  }

  invalidate(): void {
    this.#stale = true
  }

  async partitions(topic: string): Promise<readonly PartitionState[]> {
    if (this.#stale || !this.#topics.has(topic)) await this.refresh()
    const partitions = this.#topics.get(topic)
    if (!partitions) throw new KafkaError('UNKNOWN_TOPIC_OR_PARTITION', `Unknown topic ${topic}`)
    return partitions
  }

  /** A request any broker can answer: the first one that is reachable does. */
  async toAnyBroker<T>(call: (broker: Broker) => T | Promise<T>): Promise<T> {
    if (this.#stale) await this.refresh()
    let last: unknown = new KafkaError('NETWORK_EXCEPTION', 'No broker could be reached')
    for (const id of new Set([...this.#brokers, ...this.#connection.bootstrap])) {
      try {
        return await this.send(id, call)
      } catch (error) {
        if (!hasCode(error, 'NETWORK_EXCEPTION')) throw error
        last = error
      }
    }
    throw last
  }

  async leader(tp: TopicPartition): Promise<number> {
    let leader = (await this.partitions(tp.topic))[tp.partition]?.leader ?? -1
    if (leader < 0) {
      await this.refresh()
      leader = this.#topics.get(tp.topic)?.[tp.partition]?.leader ?? -1
    }
    if (leader < 0) throw new KafkaError('LEADER_NOT_AVAILABLE', `No leader for ${tp.topic}-${tp.partition}`)
    return leader
  }

  /** A request to a partition's leader; a stale leader makes the cache refresh before the next try. */
  async toLeader<T>(tp: TopicPartition, call: (broker: Broker) => T | Promise<T>): Promise<T> {
    const leader = await this.leader(tp)
    try {
      return await this.send(leader, call)
    } catch (error) {
      if (isRetriable(error)) this.invalidate()
      throw error
    }
  }

  /** A request to a coordinator, with retries until `timeoutMs`. */
  async toCoordinator<T>(type: CoordinatorType, key: string, call: (broker: Broker) => T | Promise<T>, timeoutMs: number): Promise<T> {
    const cacheKey = `${type}:${key}`
    return withRetries(
      async () => {
        let coordinator = this.#coordinators.get(cacheKey)
        if (coordinator === undefined) {
          coordinator = await this.#findCoordinator(type, key)
          this.#coordinators.set(cacheKey, coordinator)
        }
        try {
          return await this.send(coordinator, call)
        } catch (error) {
          if (hasCode(error, 'NOT_COORDINATOR', 'COORDINATOR_NOT_AVAILABLE', 'NETWORK_EXCEPTION')) this.#coordinators.delete(cacheKey)
          throw error
        }
      },
      { deadline: Date.now() + timeoutMs, backoffMs: this.#backoffMs },
    )
  }

  async #findCoordinator(type: CoordinatorType, key: string): Promise<number> {
    return this.toAnyBroker((b) => b.findCoordinator(type, key))
  }
}
