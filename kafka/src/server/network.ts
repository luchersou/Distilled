/**
 * The network between brokers, the controller and clients.
 *
 * Every request in the model goes through `send`, which is where failures
 * come from: a broker that is down, a broker cut off from the others, or a
 * response lost on the way back after the request already took effect.
 * That last one is the failure idempotence exists for: the producer cannot
 * tell it apart from a request that never arrived, so it must retry, and
 * the broker must recognise the retry.
 */
import { KafkaError } from '../protocol.ts'
import type { Broker } from './broker.ts'
import type { Controller } from './controller.ts'

/** A broker id, or a client (which can always be reached and is never isolated). */
export type NodeId = number | 'client'

export class Network {
  readonly controller: Controller
  readonly #brokers = new Map<number, Broker>()
  readonly #isolated = new Set<number>()
  readonly #lostResponses = new Map<number, number>()

  constructor(controller: Controller) {
    this.controller = controller
  }

  register(broker: Broker): void {
    this.#brokers.set(broker.id, broker)
  }

  broker(id: number): Broker | undefined {
    return this.#brokers.get(id)
  }

  get brokerIds(): number[] {
    return [...this.#brokers.keys()]
  }

  /** Cuts a broker off from everyone: the controller, the other brokers and the clients. */
  isolate(brokerId: number): void {
    this.#isolated.add(brokerId)
  }

  heal(brokerId: number): void {
    this.#isolated.delete(brokerId)
  }

  /** The next `count` client requests to this broker take effect, but their responses never arrive. */
  loseResponses(brokerId: number, count = 1): void {
    this.#lostResponses.set(brokerId, (this.#lostResponses.get(brokerId) ?? 0) + count)
  }

  #reachable(from: NodeId, to: number): boolean {
    const broker = this.#brokers.get(to)
    if (!broker?.running || this.#isolated.has(to)) return false
    if (from === 'client') return true
    return this.#brokers.get(from)?.running === true && !this.#isolated.has(from)
  }

  /** A request from `from` to broker `to`. It fails if either end is down or cut off, before or during the call. */
  async send<T>(from: NodeId, to: number, call: (broker: Broker) => T | Promise<T>): Promise<T> {
    if (!this.#reachable(from, to)) throw unreachable(to)
    const broker = this.#brokers.get(to)!
    const result = await Promise.race([
      Promise.resolve().then(() => call(broker)),
      broker.stopped.then(() => Promise.reject(unreachable(to))),
    ])
    if (!this.#reachable(from, to)) throw unreachable(to)
    const lost = this.#lostResponses.get(to) ?? 0
    if (lost > 0 && from === 'client') {
      this.#lostResponses.set(to, lost - 1)
      throw new KafkaError('NETWORK_EXCEPTION', `The response from broker ${to} was lost`)
    }
    return result
  }

  /** A request from a broker to the controller. */
  async toController<T>(from: number, call: (controller: Controller) => T | Promise<T>): Promise<T> {
    if (this.#brokers.get(from)?.running !== true || this.#isolated.has(from)) throw unreachable('controller')
    const result = await call(this.controller)
    if (this.#isolated.has(from)) throw unreachable('controller')
    return result
  }
}

function unreachable(to: number | string): KafkaError {
  return new KafkaError('NETWORK_EXCEPTION', `Cannot reach ${typeof to === 'number' ? `broker ${to}` : to}`)
}
