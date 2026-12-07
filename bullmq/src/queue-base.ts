/**
 * What Queue, Worker and QueueEvents share: a name, a connection, the key
 * layout and the scripts.
 *
 * None of them owns the queue. Each one is just a client of the store that
 * knows the queue's name. That is why a producer in a web server, workers in
 * five containers and a dashboard can all point at the same queue: they all
 * compute the same key names.
 */
import { EventEmitter } from 'node:events'
import type { MemoryRedis } from './redis/memory-redis.ts'
import { queueKeys, type QueueKeys } from './queue-keys.ts'
import { Scripts } from './scripts/index.ts'

export interface QueueBaseOptions {
  /** The store. In the original, an ioredis connection or its options. */
  readonly connection: MemoryRedis
  /** Default `bull`. */
  readonly prefix?: string
}

export class QueueBase extends EventEmitter {
  readonly name: string
  readonly keys: QueueKeys
  readonly scripts: Scripts
  protected readonly connection: MemoryRedis
  protected closing: Promise<void> | undefined

  constructor(name: string, opts: QueueBaseOptions) {
    super()
    if (!name) throw new Error('Queue name must be provided')
    if (name.includes(':')) throw new Error('Queue name cannot contain :')
    this.name = name
    this.connection = opts.connection
    this.keys = queueKeys(name, opts.prefix)
    this.scripts = new Scripts(opts.connection, this.keys)
  }

  get qualifiedName(): string {
    return this.keys.queueKey
  }
}
