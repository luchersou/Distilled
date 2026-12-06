/**
 * The server: sockets in, commands executed, replies out.
 *
 * Redis runs all commands on a single thread, driven by an event loop
 * (`ae.c`, on top of epoll/kqueue). That one decision explains much of its
 * design: no locks anywhere, every command is atomic, and commands must be
 * fast because a slow one blocks everybody.
 *
 * Node.js has the same architecture built in — one thread and an event loop
 * on top of the same OS primitives — so here `node:net` plays the role of
 * `ae.c` + `networking.c`. As long as command handlers stay synchronous
 * (they never `await`), each command runs start to finish without any other
 * client getting in between, exactly like in Redis.
 *
 * Each round of the loop does what Redis does:
 *   1. read whatever bytes arrived and execute every complete command;
 *   2. `beforeSleep`: append writes to the AOF, *then* flush replies;
 *   3. on a timer (`serverCron`, `hz` times per second): expire keys.
 */
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net'
import { processCommand, type ServerContext } from './commands/command-table.ts'
import { commandTable } from './commands/index.ts'
import { PubSub } from './commands/pubsub.ts'
import { Connection } from './connection.ts'
import { AppendOnlyFile } from './persistence/aof.ts'
import { ProtocolError } from './protocol/resp-parser.ts'
import { ErrorReply } from './protocol/resp-writer.ts'
import { Database } from './storage/database.ts'
import { DEFAULT_ENCODING_LIMITS, type EncodingLimits } from './storage/redis-object.ts'

export interface RedisServerOptions {
  /** 0 picks a free port. Default 6379. */
  readonly port?: number
  readonly host?: string
  /** Number of databases for SELECT. Default 16. */
  readonly databases?: number
  /** Enables the append-only file at this path. */
  readonly aofPath?: string
  /** How many times per second the cron runs. Default 10, like Redis. */
  readonly hz?: number
  /** Clock in ms. Injectable for tests. */
  readonly now?: () => number
  readonly encodingLimits?: Partial<EncodingLimits>
}

export class RedisServer implements ServerContext {
  readonly databases: Database[]
  readonly commands = commandTable
  readonly limits: EncodingLimits
  readonly pubsub = new PubSub()

  readonly #options: RedisServerOptions
  readonly #now: () => number
  readonly #aof: AppendOnlyFile | undefined
  readonly #tcp: Server
  readonly #sockets = new Set<Socket>()
  readonly #pendingWrites = new Set<Connection>()
  #cron: ReturnType<typeof setInterval> | undefined
  #loading = false

  constructor(options: RedisServerOptions = {}) {
    this.#options = options
    this.#now = options.now ?? Date.now
    this.limits = { ...DEFAULT_ENCODING_LIMITS, ...options.encodingLimits }
    this.#aof = options.aofPath ? new AppendOnlyFile(options.aofPath) : undefined
    this.databases = Array.from(
      { length: options.databases ?? 16 },
      (_, id) =>
        new Database(id, {
          now: this.#now,
          // An expired key is deleted on this server, so the deletion is
          // logged too: replaying the AOF must not bring the key back.
          onExpired: (key) => this.propagate(id, ['DEL', key]),
        }),
    )
    this.#tcp = createServer((socket) => this.#accept(socket))
  }

  now(): number {
    return this.#now()
  }

  propagate(dbIndex: number, argv: ReadonlyArray<string>): void {
    // Commands replayed from the AOF are already in it.
    if (!this.#loading) this.#aof?.append(dbIndex, argv)
  }

  /** Loads the AOF (if any), starts the cron and accepts connections. */
  async listen(): Promise<AddressInfo> {
    if (this.#aof) {
      this.#loading = true
      // The AOF is replayed through a fake client, using the normal command path.
      const loader = new Connection(() => {})
      this.#aof.load((argv) => processCommand(this, loader, argv))
      this.#loading = false
      this.#aof.open()
    }

    this.#cron = setInterval(() => this.#serverCron(), 1000 / (this.#options.hz ?? 10))
    await new Promise<void>((resolve) =>
      this.#tcp.listen(this.#options.port ?? 6379, this.#options.host ?? '127.0.0.1', resolve),
    )
    return this.#tcp.address() as AddressInfo
  }

  async close(): Promise<void> {
    clearInterval(this.#cron)
    for (const socket of this.#sockets) socket.destroy()
    await new Promise<void>((resolve) => this.#tcp.close(() => resolve()))
    this.#aof?.close()
  }

  #accept(socket: Socket): void {
    const client = new Connection(
      (data) => socket.write(data),
      (connection) => this.#pendingWrites.add(connection),
    )
    this.#sockets.add(socket)

    socket.on('data', (chunk: Buffer) => {
      client.parser.feed(chunk)
      try {
        // A chunk may hold many pipelined commands; run every complete one.
        for (let argv = client.parser.nextCommand(); argv !== undefined; argv = client.parser.nextCommand()) {
          if (argv.length > 0) processCommand(this, client, argv)
        }
      } catch (error) {
        if (!(error instanceof ProtocolError)) throw error
        client.write(new ErrorReply(`ERR Protocol error: ${error.message}`))
        this.#beforeSleep()
        socket.end()
        return
      }
      this.#beforeSleep()
    })

    socket.on('close', () => {
      this.pubsub.removeClient(client)
      this.#sockets.delete(socket)
      this.#pendingWrites.delete(client)
    })
    socket.on('error', () => {}) // e.g. ECONNRESET; 'close' follows and cleans up
  }

  /**
   * Runs at the end of every event-loop round, before waiting for more I/O.
   * Order matters: the AOF is written before any reply leaves the server.
   */
  #beforeSleep(): void {
    this.#aof?.flush()
    for (const connection of this.#pendingWrites) connection.flush()
    this.#pendingWrites.clear()
  }

  /** Periodic background work. Real Redis does much more here (stats, rehashing, eviction...). */
  #serverCron(): void {
    for (const db of this.databases) db.activeExpireCycle()
    this.#beforeSleep()
  }
}
