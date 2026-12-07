/**
 * QueueEvents: hear about every job of a queue, whichever worker runs it.
 *
 * A worker's own events ('completed', 'failed'...) only tell you about the
 * jobs *that* worker ran. To follow a queue from anywhere (a web server
 * waiting for a result, a dashboard), the scripts write each transition to
 * a Redis stream, `bull:<queue>:events`, and QueueEvents reads it.
 *
 * Why a stream and not pub/sub? A pub/sub message reaches only the clients
 * connected at that instant. A stream keeps the last `maxLenEvents` entries
 * and each reader tracks its own position (the last id it saw), so a
 * listener that reconnects can resume where it stopped instead of missing
 * events. Readers block on `XREAD BLOCK`, so there is no polling.
 *
 * Each event is emitted twice: as `completed` and as `completed:<jobId>`,
 * so that waiting for one job does not mean filtering every event.
 */
import { QueueBase, type QueueBaseOptions } from './queue-base.ts'
import type { StreamEntry } from './redis/memory-redis.ts'

export interface QueueEventsOptions extends QueueBaseOptions {
  /** Start after this stream id. Default `$`: only events from now on. */
  readonly lastEventId?: string
  /** How long one XREAD blocks, in ms. Default 10 000. */
  readonly blockingTimeout?: number
  readonly autorun?: boolean
}

export class QueueEvents extends QueueBase {
  readonly #opts: QueueEventsOptions
  #running: Promise<void> | undefined
  #ready: Promise<void> | undefined
  #abort = new AbortController()
  #closingFlag = false

  constructor(name: string, opts: QueueEventsOptions) {
    super(name, opts)
    this.#opts = opts
    if (opts.autorun !== false) {
      this.run().catch((error) => this.emit('error', error))
    }
  }

  /** Resolves once the reader has a position in the stream, so no later event can be missed. */
  waitUntilReady(): Promise<void> {
    return this.#ready ?? Promise.reject(new Error('QueueEvents is not running. Call run().'))
  }

  run(): Promise<void> {
    if (this.#running) throw new Error('Queue Events is already running.')
    // `$` means "after the newest entry". Resolve it to a real id once, at the
    // start; resolving it on every read would skip events that arrive between reads.
    let lastId = this.#opts.lastEventId ?? '$'
    this.#ready = this.connection.eval((redis) => {
      if (lastId === '$') lastId = redis.xlastId(this.keys.events)
    })
    this.#running = this.#ready.then(async () => {
      while (!this.#closingFlag) {
        const entries = await this.connection.xreadBlocking(
          this.keys.events,
          lastId,
          this.#opts.blockingTimeout ?? 10_000,
          this.#abort.signal,
        )
        for (const entry of entries) {
          lastId = entry.id
          this.#dispatch(entry)
        }
      }
    })
    return this.#running
  }

  #dispatch({ id, fields }: StreamEntry): void {
    const { event, ...args } = fields
    const parsed: Record<string, unknown> = { ...args }
    // Values travel as strings; decode the ones that are JSON or numbers.
    if (event === 'completed') parsed.returnvalue = JSON.parse(args.returnvalue ?? 'null')
    if (event === 'progress') parsed.data = JSON.parse(args.data ?? 'null')
    if (event === 'delayed') parsed.delay = Number(args.delay)

    if (event === 'drained') {
      this.emit('drained', id)
      return
    }
    this.emit(event!, parsed, id)
    if (args.jobId !== undefined) this.emit(`${event}:${args.jobId}`, parsed, id)
  }

  async close(): Promise<void> {
    if (this.closing) return this.closing
    this.#closingFlag = true
    this.#abort.abort()
    this.closing = Promise.resolve(this.#running).then(() => undefined)
    return this.closing
  }
}
