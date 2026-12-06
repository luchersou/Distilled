/**
 * How a command goes from an array of strings to a reply.
 *
 *   processCommand   — the gatekeeper: looks the command up, checks arity,
 *                      enforces connection modes (MULTI queueing, pub/sub).
 *   call             — runs the handler and, if it changed data, propagates
 *                      the command to the append-only file.
 *
 * Commands are plain data (`CommandSpec`): a name, an arity, flags and a
 * handler. The server knows nothing about individual commands, and adding
 * one is just adding an entry to a table.
 */
import type { Connection } from '../connection.ts'
import { ErrorReply, SimpleString, type Reply } from '../protocol/resp-writer.ts'
import type { Database } from '../storage/database.ts'
import type { EncodingLimits, RedisObject, RedisType } from '../storage/redis-object.ts'
import type { PubSub } from './pubsub.ts'

/** What commands can see of the server. */
export interface ServerContext {
  readonly databases: ReadonlyArray<Database>
  readonly commands: ReadonlyMap<string, CommandSpec>
  readonly limits: EncodingLimits
  readonly pubsub: PubSub
  now(): number
  /** Records a write command so it can be replayed later (AOF). */
  propagate(dbIndex: number, argv: ReadonlyArray<string>): void
}

/** Returned by handlers that already wrote their replies (e.g. SUBSCRIBE writes one per channel). */
export const NO_REPLY = Symbol('NO_REPLY')
const QUEUED = new SimpleString('QUEUED')
export type CommandResult = Reply | typeof NO_REPLY

export interface CommandSpec {
  readonly name: string
  /**
   * Redis's arity convention, counting the command name itself:
   * positive = exactly that many arguments, negative = at least |arity|.
   * `GET key` is 2, `DEL key [key ...]` is -2.
   */
  readonly arity: number
  /** May modify data, so it must be written to the AOF when it does. */
  readonly write?: boolean
  /** Allowed while the connection is subscribed to channels. */
  readonly allowedWhileSubscribed?: boolean
  readonly handler: (ctx: CommandContext) => CommandResult
}

/** An expected failure, turned into an error reply (`-ERR ...`) by `call`. */
export class CommandError extends Error {}

export class CommandContext {
  readonly server: ServerContext
  readonly client: Connection
  readonly argv: ReadonlyArray<string>
  #dirty = false
  #propagateAs: ReadonlyArray<string> | undefined

  constructor(server: ServerContext, client: Connection, argv: ReadonlyArray<string>) {
    this.server = server
    this.client = client
    this.argv = argv
  }

  get db(): Database {
    return this.server.databases[this.client.dbIndex]!
  }

  get isDirty(): boolean {
    return this.#dirty
  }

  get propagatedArgv(): ReadonlyArray<string> {
    return this.#propagateAs ?? this.argv
  }

  /**
   * Marks that data changed. Only then is the command logged: a `SET k v NX`
   * that did nothing must not be replayed, because on replay it might succeed.
   */
  markDirty(): void {
    this.#dirty = true
  }

  /**
   * Logs a different command than the one received, when replaying the
   * original would not give the same result. `EXPIRE k 10` is relative to
   * *now*, so it is logged as `PEXPIREAT k <absolute ms>`: replaying the AOF
   * an hour later must not give the key another 10 seconds.
   */
  propagateAs(argv: ReadonlyArray<string>): void {
    this.#dirty = true
    this.#propagateAs = argv
  }
}

export function processCommand(server: ServerContext, client: Connection, argv: string[]): void {
  const name = argv[0]!.toLowerCase()
  const spec = server.commands.get(name)

  const reject = (message: string) => {
    // An error while queueing poisons the whole transaction.
    if (client.multi) client.multi.aborted = true
    client.write(new ErrorReply(message))
  }

  if (!spec) {
    const args = argv.slice(1, 4).map((arg) => `'${arg}'`).join(' ')
    return reject(`ERR unknown command '${argv[0]}', with args beginning with: ${args}`)
  }
  if ((spec.arity > 0 && argv.length !== spec.arity) || argv.length < -spec.arity) {
    return reject(`ERR wrong number of arguments for '${name}' command`)
  }
  if (client.subscriptions.size > 0 && !spec.allowedWhileSubscribed) {
    return reject(
      `ERR Can't execute '${name}': only (P|S)SUBSCRIBE / (P|S)UNSUBSCRIBE / PING / QUIT / RESET are allowed in this context`,
    )
  }
  if (client.multi && !['exec', 'discard', 'multi'].includes(name)) {
    client.multi.queue.push(argv)
    return client.write(QUEUED)
  }

  const result = call(server, client, spec, argv)
  if (result !== NO_REPLY) client.write(result)
}

/** Runs one command. Also used by EXEC to run each queued command. */
export function call(
  server: ServerContext,
  client: Connection,
  spec: CommandSpec,
  argv: ReadonlyArray<string>,
): CommandResult {
  const ctx = new CommandContext(server, client, argv)
  const dbIndex = client.dbIndex
  let result: CommandResult
  try {
    result = spec.handler(ctx)
  } catch (error) {
    if (error instanceof CommandError) return new ErrorReply(error.message)
    console.error(error)
    return new ErrorReply('ERR internal error')
  }
  if (spec.write && ctx.isDirty) server.propagate(dbIndex, ctx.propagatedArgv)
  return result
}

// ---------------------------------------------------------------------------
// Helpers shared by command implementations
// ---------------------------------------------------------------------------

export const WRONG_TYPE = 'WRONGTYPE Operation against a key holding the wrong kind of value'
export const NOT_AN_INTEGER = 'ERR value is not an integer or out of range'
export const SYNTAX_ERROR = 'ERR syntax error'

/**
 * Looks up a key and checks its type. Every typed command starts here, which
 * is why `LPUSH` on a string key fails with WRONGTYPE instead of corrupting it.
 */
export function lookupTyped<T extends RedisType>(
  ctx: CommandContext,
  key: string,
  type: T,
): Extract<RedisObject, { type: T }> | undefined {
  const object = ctx.db.lookup(key)
  if (object === undefined) return undefined
  if (object.type !== type) throw new CommandError(WRONG_TYPE)
  return object as Extract<RedisObject, { type: T }>
}

/** Parses a 64-bit signed integer argument. */
export function parseInteger(text: string): bigint {
  if (!/^-?\d+$/.test(text)) throw new CommandError(NOT_AN_INTEGER)
  const value = BigInt(text)
  if (value < -(2n ** 63n) || value >= 2n ** 63n) throw new CommandError(NOT_AN_INTEGER)
  return value
}

/** Parses an integer argument that must fit a JS number (indexes, counts, times). */
export function parseSafeInteger(text: string): number {
  const value = parseInteger(text)
  if (value < BigInt(Number.MIN_SAFE_INTEGER) || value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new CommandError(NOT_AN_INTEGER)
  }
  return Number(value)
}

/** Integers go back to the client as numbers when exact, as bigint otherwise. */
export function integerReply(value: bigint): number | bigint {
  return value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value
}

/**
 * Resolves Redis-style inclusive ranges where negative indexes count from
 * the end (-1 is the last element). Returns undefined for an empty range.
 */
export function normalizeRange(start: number, stop: number, length: number): [number, number] | undefined {
  if (start < 0) start += length
  if (stop < 0) stop += length
  if (start < 0) start = 0
  if (stop >= length) stop = length - 1
  if (start > stop || start >= length) return undefined
  return [start, stop]
}
