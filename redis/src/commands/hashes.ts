/**
 * Hash commands (Redis's t_hash.c), and the hash's two encodings.
 *
 * A small hash is a flat array of [field, value] pairs ("listpack"): lookups
 * are linear scans, but for a handful of fields that beats a hash table,
 * which spends memory on buckets and pointers. Once the hash has too many
 * fields, or a field/value too long, it is converted — once, one way — into
 * a Dict. Commands never notice; only `OBJECT ENCODING` shows the change.
 */
import { Dict } from '../storage/dict.ts'
import type { EncodingLimits, HashObject } from '../storage/redis-object.ts'
import { CommandError, lookupTyped, type CommandContext, type CommandSpec } from './command-table.ts'

function hashGet(hash: HashObject, field: string): string | undefined {
  if (hash.value.encoding === 'hashtable') return hash.value.dict.get(field)
  return hash.value.pairs.find(([f]) => f === field)?.[1]
}

/** Returns true if the field is new. Converts to a hashtable first if needed. */
function hashSet(hash: HashObject, field: string, value: string, limits: EncodingLimits): boolean {
  if (hash.value.encoding === 'listpack') {
    const tooLong =
      Buffer.byteLength(field) > limits.hashMaxListpackValue || Buffer.byteLength(value) > limits.hashMaxListpackValue
    const existing = hash.value.pairs.find(([f]) => f === field)
    if (existing && !tooLong) {
      existing[1] = value
      return false
    }
    if (tooLong || hash.value.pairs.length + 1 > limits.hashMaxListpackEntries) {
      convertToHashtable(hash)
    } else {
      hash.value.pairs.push([field, value])
      return true
    }
  }
  return (hash.value as { dict: Dict<string> }).dict.set(field, value)
}

function convertToHashtable(hash: HashObject): void {
  if (hash.value.encoding === 'hashtable') return
  const dict = new Dict<string>()
  for (const [field, value] of hash.value.pairs) dict.set(field, value)
  hash.value = { encoding: 'hashtable', dict }
}

function hashDelete(hash: HashObject, field: string): boolean {
  if (hash.value.encoding === 'hashtable') return hash.value.dict.delete(field)
  const index = hash.value.pairs.findIndex(([f]) => f === field)
  if (index === -1) return false
  hash.value.pairs.splice(index, 1)
  return true
}

function hashEntries(hash: HashObject): Array<[string, string]> {
  return hash.value.encoding === 'hashtable' ? [...hash.value.dict.entries()] : hash.value.pairs
}

function hashLength(hash: HashObject): number {
  return hash.value.encoding === 'hashtable' ? hash.value.dict.size : hash.value.pairs.length
}

/** HSET key field value [field value ...] — returns how many fields were new. */
function hset(ctx: CommandContext) {
  if (ctx.argv.length % 2 !== 0) throw new CommandError("ERR wrong number of arguments for 'hset' command")
  const key = ctx.argv[1]!
  let hash = lookupTyped(ctx, key, 'hash')
  if (!hash) {
    hash = { type: 'hash', value: { encoding: 'listpack', pairs: [] } }
    ctx.db.set(key, hash)
  }
  let added = 0
  for (let i = 2; i < ctx.argv.length; i += 2) {
    if (hashSet(hash, ctx.argv[i]!, ctx.argv[i + 1]!, ctx.server.limits)) added++
  }
  ctx.markDirty()
  return added
}

function hdel(ctx: CommandContext) {
  const key = ctx.argv[1]!
  const hash = lookupTyped(ctx, key, 'hash')
  if (!hash) return 0
  const deleted = ctx.argv.slice(2).filter((field) => hashDelete(hash, field)).length
  if (hashLength(hash) === 0) ctx.db.delete(key)
  if (deleted > 0) ctx.markDirty()
  return deleted
}

function hgetall(ctx: CommandContext) {
  const hash = lookupTyped(ctx, ctx.argv[1]!, 'hash')
  return hash ? hashEntries(hash).flat() : []
}

export const hashCommands: CommandSpec[] = [
  { name: 'hset', arity: -4, write: true, handler: hset },
  {
    name: 'hget',
    arity: 3,
    handler: (ctx) => {
      const hash = lookupTyped(ctx, ctx.argv[1]!, 'hash')
      return (hash && hashGet(hash, ctx.argv[2]!)) ?? null
    },
  },
  { name: 'hdel', arity: -3, write: true, handler: hdel },
  { name: 'hgetall', arity: 2, handler: hgetall },
  {
    name: 'hlen',
    arity: 2,
    handler: (ctx) => {
      const hash = lookupTyped(ctx, ctx.argv[1]!, 'hash')
      return hash ? hashLength(hash) : 0
    },
  },
]
