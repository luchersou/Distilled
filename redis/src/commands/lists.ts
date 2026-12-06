/** List commands (Redis's t_list.c). */
import type { ListObject } from '../storage/redis-object.ts'
import { lookupTyped, normalizeRange, parseSafeInteger, type CommandContext, type CommandSpec } from './command-table.ts'

function push(ctx: CommandContext, end: 'left' | 'right') {
  const key = ctx.argv[1]!
  let list = lookupTyped(ctx, key, 'list')
  if (!list) {
    list = { type: 'list', items: [] }
    ctx.db.set(key, list)
  }
  // LPUSH k a b c inserts one by one at the head, so the list reads c b a.
  for (const value of ctx.argv.slice(2)) {
    if (end === 'left') list.items.unshift(value)
    else list.items.push(value)
  }
  ctx.markDirty()
  return list.items.length
}

function pop(ctx: CommandContext, end: 'left' | 'right') {
  const key = ctx.argv[1]!
  const list = lookupTyped(ctx, key, 'list')
  if (!list) return null
  const value = end === 'left' ? list.items.shift() : list.items.pop()
  deleteIfEmpty(ctx, key, list)
  ctx.markDirty()
  return value ?? null
}

/**
 * Redis never stores an empty aggregate: removing the last element removes
 * the key. That keeps "key exists" equivalent to "has data" for every type.
 */
function deleteIfEmpty(ctx: CommandContext, key: string, list: ListObject): void {
  if (list.items.length === 0) ctx.db.delete(key)
}

function lrange(ctx: CommandContext) {
  const list = lookupTyped(ctx, ctx.argv[1]!, 'list')
  if (!list) return []
  const range = normalizeRange(parseSafeInteger(ctx.argv[2]!), parseSafeInteger(ctx.argv[3]!), list.items.length)
  return range ? list.items.slice(range[0], range[1] + 1) : []
}

export const listCommands: CommandSpec[] = [
  { name: 'lpush', arity: -3, write: true, handler: (ctx) => push(ctx, 'left') },
  { name: 'rpush', arity: -3, write: true, handler: (ctx) => push(ctx, 'right') },
  { name: 'lpop', arity: 2, write: true, handler: (ctx) => pop(ctx, 'left') },
  { name: 'rpop', arity: 2, write: true, handler: (ctx) => pop(ctx, 'right') },
  { name: 'lrange', arity: 4, handler: lrange },
  { name: 'llen', arity: 2, handler: (ctx) => lookupTyped(ctx, ctx.argv[1]!, 'list')?.items.length ?? 0 },
]
