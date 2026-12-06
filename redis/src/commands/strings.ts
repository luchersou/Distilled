/** String commands (Redis's t_string.c). */
import { OK } from '../protocol/resp-writer.ts'
import {
  CommandError,
  integerReply,
  lookupTyped,
  parseInteger,
  parseSafeInteger,
  SYNTAX_ERROR,
  type CommandContext,
  type CommandSpec,
} from './command-table.ts'

function get(ctx: CommandContext) {
  return lookupTyped(ctx, ctx.argv[1]!, 'string')?.value ?? null
}

/** SET key value [NX | XX] [EX seconds | PX ms | PXAT ms-timestamp] [KEEPTTL] */
function set(ctx: CommandContext) {
  const [, key, value] = ctx.argv as [string, string, string]
  let condition: 'NX' | 'XX' | undefined
  let expireAt: number | undefined
  let keepTtl = false

  for (let i = 3; i < ctx.argv.length; i++) {
    const option = ctx.argv[i]!.toUpperCase()
    if ((option === 'NX' || option === 'XX') && !condition) {
      condition = option
    } else if (option === 'KEEPTTL' && expireAt === undefined) {
      keepTtl = true
    } else if ((option === 'EX' || option === 'PX' || option === 'PXAT') && expireAt === undefined && !keepTtl) {
      const raw = ctx.argv[++i]
      if (raw === undefined) throw new CommandError(SYNTAX_ERROR)
      const amount = parseSafeInteger(raw)
      if (amount <= 0) throw new CommandError("ERR invalid expire time in 'set' command")
      expireAt = option === 'EX' ? ctx.db.now() + amount * 1000 : option === 'PX' ? ctx.db.now() + amount : amount
    } else {
      throw new CommandError(SYNTAX_ERROR)
    }
  }

  const exists = ctx.db.exists(key)
  if ((condition === 'NX' && exists) || (condition === 'XX' && !exists)) return null

  ctx.db.set(key, { type: 'string', value }, { keepTtl })
  if (expireAt === undefined) {
    ctx.markDirty()
  } else {
    ctx.db.setExpire(key, expireAt)
    // Relative TTLs become absolute in the log, for the same reason as EXPIRE.
    ctx.propagateAs(['SET', key, value, 'PXAT', String(expireAt)])
  }
  return OK
}

/** INCR, DECR, INCRBY, DECRBY: integers are stored as strings and parsed on demand. */
function incrementBy(ctx: CommandContext, delta: bigint) {
  const key = ctx.argv[1]!
  const current = lookupTyped(ctx, key, 'string')
  // The stored string must itself be a valid integer, or INCR fails with ERR.
  const value = current ? parseInteger(current.value) : 0n

  const result = value + delta
  if (result < -(2n ** 63n) || result >= 2n ** 63n) {
    throw new CommandError('ERR increment or decrement would overflow')
  }
  // Modifying in place keeps the key's TTL, unlike SET.
  if (current) current.value = String(result)
  else ctx.db.set(key, { type: 'string', value: String(result) })
  ctx.markDirty()
  return integerReply(result)
}

function append(ctx: CommandContext) {
  const [, key, suffix] = ctx.argv as [string, string, string]
  const current = lookupTyped(ctx, key, 'string')
  if (current) current.value += suffix
  else ctx.db.set(key, { type: 'string', value: suffix })
  ctx.markDirty()
  return Buffer.byteLength(current?.value ?? suffix)
}

function strlen(ctx: CommandContext) {
  const current = lookupTyped(ctx, ctx.argv[1]!, 'string')
  return current ? Buffer.byteLength(current.value) : 0
}

export const stringCommands: CommandSpec[] = [
  { name: 'get', arity: 2, handler: get },
  { name: 'set', arity: -3, write: true, handler: set },
  { name: 'incr', arity: 2, write: true, handler: (ctx) => incrementBy(ctx, 1n) },
  { name: 'decr', arity: 2, write: true, handler: (ctx) => incrementBy(ctx, -1n) },
  { name: 'incrby', arity: 3, write: true, handler: (ctx) => incrementBy(ctx, parseInteger(ctx.argv[2]!)) },
  { name: 'decrby', arity: 3, write: true, handler: (ctx) => incrementBy(ctx, -parseInteger(ctx.argv[2]!)) },
  { name: 'append', arity: 3, write: true, handler: append },
  { name: 'strlen', arity: 2, handler: strlen },
]
