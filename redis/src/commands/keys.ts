/**
 * Commands that work on keys regardless of their type, plus connection and
 * server basics (PING, SELECT...). In Redis these live in db.c, expire.c
 * and server.c.
 */
import { OK, SimpleString } from '../protocol/resp-writer.ts'
import { encodingOf } from '../storage/redis-object.ts'
import { CommandError, parseSafeInteger, type CommandContext, type CommandSpec } from './command-table.ts'

function ping(ctx: CommandContext) {
  const message = ctx.argv[1]
  // A subscribed connection only receives arrays, so even PONG becomes one.
  if (ctx.client.subscriptions.size > 0) return ['pong', message ?? '']
  return message ?? new SimpleString('PONG')
}

function select(ctx: CommandContext) {
  const index = parseSafeInteger(ctx.argv[1]!)
  if (index < 0 || index >= ctx.server.databases.length) throw new CommandError('ERR DB index is out of range')
  ctx.client.dbIndex = index
  return OK
}

function del(ctx: CommandContext) {
  let deleted = 0
  for (const key of ctx.argv.slice(1)) {
    if (ctx.db.delete(key)) deleted++
  }
  if (deleted > 0) ctx.markDirty()
  return deleted
}

function exists(ctx: CommandContext) {
  return ctx.argv.slice(1).filter((key) => ctx.db.exists(key)).length
}

function type(ctx: CommandContext) {
  return new SimpleString(ctx.db.lookup(ctx.argv[1]!)?.type ?? 'none')
}

/** Shared by EXPIRE (seconds, relative), PEXPIRE (ms, relative) and PEXPIREAT (ms, absolute). */
function expireCommand(unitMs: number, absolute: boolean) {
  return (ctx: CommandContext) => {
    const key = ctx.argv[1]!
    const amount = parseSafeInteger(ctx.argv[2]!)
    if (!ctx.db.exists(key)) return 0

    const at = absolute ? amount * unitMs : ctx.db.now() + amount * unitMs
    if (at <= ctx.db.now()) {
      // A TTL in the past means "delete now"; log it as the DEL it really is.
      ctx.db.delete(key)
      ctx.propagateAs(['DEL', key])
      return 1
    }
    ctx.db.setExpire(key, at)
    ctx.propagateAs(['PEXPIREAT', key, String(at)])
    return 1
  }
}

/** Shared by TTL (seconds) and PTTL (ms): -2 missing key, -1 no TTL. */
function ttlCommand(unitMs: number) {
  return (ctx: CommandContext) => {
    const key = ctx.argv[1]!
    if (!ctx.db.exists(key)) return -2
    const at = ctx.db.getExpire(key)
    if (at === undefined) return -1
    return Math.floor((at - ctx.db.now() + unitMs / 2) / unitMs)
  }
}

function persist(ctx: CommandContext) {
  const key = ctx.argv[1]!
  if (!ctx.db.exists(key) || !ctx.db.persist(key)) return 0
  ctx.markDirty()
  return 1
}

function object(ctx: CommandContext) {
  if (ctx.argv[1]!.toLowerCase() !== 'encoding' || ctx.argv.length !== 3) {
    throw new CommandError('ERR syntax error. Only OBJECT ENCODING <key> is supported')
  }
  const value = ctx.db.lookup(ctx.argv[2]!)
  return value ? encodingOf(value) : null
}

export const keyCommands: CommandSpec[] = [
  { name: 'ping', arity: -1, allowedWhileSubscribed: true, handler: ping },
  { name: 'echo', arity: 2, handler: (ctx) => ctx.argv[1]! },
  { name: 'select', arity: 2, handler: select },
  { name: 'dbsize', arity: 1, handler: (ctx) => ctx.db.size },
  {
    name: 'flushdb',
    arity: 1,
    write: true,
    handler: (ctx) => {
      ctx.db.flush()
      ctx.markDirty()
      return OK
    },
  },
  { name: 'del', arity: -2, write: true, handler: del },
  { name: 'exists', arity: -2, handler: exists },
  { name: 'type', arity: 2, handler: type },
  { name: 'expire', arity: 3, write: true, handler: expireCommand(1000, false) },
  { name: 'pexpire', arity: 3, write: true, handler: expireCommand(1, false) },
  { name: 'pexpireat', arity: 3, write: true, handler: expireCommand(1, true) },
  { name: 'ttl', arity: 2, handler: ttlCommand(1000) },
  { name: 'pttl', arity: 2, handler: ttlCommand(1) },
  { name: 'persist', arity: 2, write: true, handler: persist },
  { name: 'object', arity: -2, handler: object },
]
