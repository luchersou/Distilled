/**
 * Set commands (Redis's t_set.c), and the set's two encodings.
 *
 * A set whose members are all integers is stored as a *sorted array of
 * numbers* ("intset"): membership is a binary search, and numbers take far
 * less memory than strings in a hash table. Adding a non-integer member, or
 * growing past `setMaxIntsetEntries`, converts it to a Dict for good.
 */
import { Dict } from '../storage/dict.ts'
import { isCanonicalInteger, type EncodingLimits, type SetObject } from '../storage/redis-object.ts'
import { lookupTyped, type CommandContext, type CommandSpec } from './command-table.ts'

/** Integers the intset can hold exactly (Redis allows int64; JS numbers stop at 2^53). */
function asIntsetMember(member: string): number | undefined {
  if (!isCanonicalInteger(member)) return undefined
  const value = Number(member)
  return Number.isSafeInteger(value) ? value : undefined
}

/** Index of `value` in the sorted array, or `-(insertionPoint + 1)` if absent. */
function binarySearch(ints: number[], value: number): number {
  let low = 0
  let high = ints.length - 1
  while (low <= high) {
    const mid = (low + high) >>> 1
    if (ints[mid]! === value) return mid
    if (ints[mid]! < value) low = mid + 1
    else high = mid - 1
  }
  return -(low + 1)
}

function setAdd(set: SetObject, member: string, limits: EncodingLimits): boolean {
  if (set.value.encoding === 'intset') {
    const asInt = asIntsetMember(member)
    if (asInt !== undefined) {
      const index = binarySearch(set.value.ints, asInt)
      if (index >= 0) return false
      if (set.value.ints.length < limits.setMaxIntsetEntries) {
        set.value.ints.splice(-(index + 1), 0, asInt)
        return true
      }
    }
    convertToHashtable(set)
  }
  return (set.value as { dict: Dict<true> }).dict.set(member, true)
}

function convertToHashtable(set: SetObject): void {
  if (set.value.encoding === 'hashtable') return
  const dict = new Dict<true>()
  for (const value of set.value.ints) dict.set(String(value), true)
  set.value = { encoding: 'hashtable', dict }
}

function setHas(set: SetObject, member: string): boolean {
  if (set.value.encoding === 'hashtable') return set.value.dict.has(member)
  const asInt = asIntsetMember(member)
  return asInt !== undefined && binarySearch(set.value.ints, asInt) >= 0
}

function setRemove(set: SetObject, member: string): boolean {
  if (set.value.encoding === 'hashtable') return set.value.dict.delete(member)
  const asInt = asIntsetMember(member)
  const index = asInt === undefined ? -1 : binarySearch(set.value.ints, asInt)
  if (index < 0) return false
  set.value.ints.splice(index, 1)
  return true
}

function setMembers(set: SetObject): string[] {
  return set.value.encoding === 'hashtable' ? [...set.value.dict.keys()] : set.value.ints.map(String)
}

function setSize(set: SetObject): number {
  return set.value.encoding === 'hashtable' ? set.value.dict.size : set.value.ints.length
}

function sadd(ctx: CommandContext) {
  const key = ctx.argv[1]!
  let set = lookupTyped(ctx, key, 'set')
  if (!set) {
    // Like Redis, the first member decides the starting encoding.
    set = asIntsetMember(ctx.argv[2]!) !== undefined
      ? { type: 'set', value: { encoding: 'intset', ints: [] } }
      : { type: 'set', value: { encoding: 'hashtable', dict: new Dict() } }
    ctx.db.set(key, set)
  }
  const added = ctx.argv.slice(2).filter((member) => setAdd(set, member, ctx.server.limits)).length
  if (added > 0) ctx.markDirty()
  return added
}

function srem(ctx: CommandContext) {
  const key = ctx.argv[1]!
  const set = lookupTyped(ctx, key, 'set')
  if (!set) return 0
  const removed = ctx.argv.slice(2).filter((member) => setRemove(set, member)).length
  if (setSize(set) === 0) ctx.db.delete(key)
  if (removed > 0) ctx.markDirty()
  return removed
}

export const setCommands: CommandSpec[] = [
  { name: 'sadd', arity: -3, write: true, handler: sadd },
  { name: 'srem', arity: -3, write: true, handler: srem },
  {
    name: 'smembers',
    arity: 2,
    handler: (ctx) => {
      const set = lookupTyped(ctx, ctx.argv[1]!, 'set')
      return set ? setMembers(set) : []
    },
  },
  {
    name: 'sismember',
    arity: 3,
    handler: (ctx) => {
      const set = lookupTyped(ctx, ctx.argv[1]!, 'set')
      return set && setHas(set, ctx.argv[2]!) ? 1 : 0
    },
  },
  {
    name: 'scard',
    arity: 2,
    handler: (ctx) => {
      const set = lookupTyped(ctx, ctx.argv[1]!, 'set')
      return set ? setSize(set) : 0
    },
  },
]
