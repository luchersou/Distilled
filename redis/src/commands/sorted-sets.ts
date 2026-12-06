/**
 * Sorted set commands (Redis's t_zset.c).
 *
 * Every member lives in two structures at once: a Dict (member -> score) for
 * O(1) "what is the score of X?", and a SkipList ordered by (score, member)
 * for rank and range queries. Each write updates both; that duplication is
 * the price of making every sorted-set operation fast.
 */
import { Dict } from '../storage/dict.ts'
import { SkipList } from '../storage/skiplist.ts'
import {
  CommandError,
  lookupTyped,
  normalizeRange,
  parseSafeInteger,
  SYNTAX_ERROR,
  type CommandContext,
  type CommandSpec,
} from './command-table.ts'

function parseScore(text: string): number {
  const normalized = text.toLowerCase().replace(/^\+/, '')
  if (normalized === 'inf') return Infinity
  if (normalized === '-inf') return -Infinity
  const value = Number(text)
  if (text.trim() === '' || Number.isNaN(value)) throw new CommandError('ERR value is not a valid float')
  return value
}

/** Scores are doubles; Redis prints infinities as `inf` / `-inf`. */
function formatScore(score: number): string {
  if (score === Infinity) return 'inf'
  if (score === -Infinity) return '-inf'
  return String(score)
}

/** ZADD key score member [score member ...] — returns how many members were new. */
function zadd(ctx: CommandContext) {
  if ((ctx.argv.length - 2) % 2 !== 0) throw new CommandError(SYNTAX_ERROR)
  // Parse every score before touching anything, so a bad one changes nothing.
  const pairs: Array<[number, string]> = []
  for (let i = 2; i < ctx.argv.length; i += 2) pairs.push([parseScore(ctx.argv[i]!), ctx.argv[i + 1]!])

  const key = ctx.argv[1]!
  let zset = lookupTyped(ctx, key, 'zset')
  if (!zset) {
    zset = { type: 'zset', scores: new Dict(), ordered: new SkipList() }
    ctx.db.set(key, zset)
  }

  let added = 0
  for (const [score, member] of pairs) {
    const current = zset.scores.get(member)
    if (current === score) continue
    // A changed score means a new position: remove and re-insert in the skiplist.
    if (current === undefined) added++
    else zset.ordered.delete(current, member)
    zset.ordered.insert(score, member)
    zset.scores.set(member, score)
    ctx.markDirty()
  }
  return added
}

function zrem(ctx: CommandContext) {
  const key = ctx.argv[1]!
  const zset = lookupTyped(ctx, key, 'zset')
  if (!zset) return 0
  let removed = 0
  for (const member of ctx.argv.slice(2)) {
    const score = zset.scores.get(member)
    if (score === undefined) continue
    zset.scores.delete(member)
    zset.ordered.delete(score, member)
    removed++
  }
  if (zset.scores.size === 0) ctx.db.delete(key)
  if (removed > 0) ctx.markDirty()
  return removed
}

/** ZRANGE key start stop [WITHSCORES] — by rank, lowest score first. */
function zrange(ctx: CommandContext) {
  const withScores = ctx.argv.length === 5 && ctx.argv[4]!.toUpperCase() === 'WITHSCORES'
  if (ctx.argv.length === 5 && !withScores) throw new CommandError(SYNTAX_ERROR)

  const zset = lookupTyped(ctx, ctx.argv[1]!, 'zset')
  if (!zset) return []
  const range = normalizeRange(parseSafeInteger(ctx.argv[2]!), parseSafeInteger(ctx.argv[3]!), zset.ordered.length)
  if (!range) return []
  const items = zset.ordered.range(range[0], range[1])
  return withScores ? items.flatMap(([member, score]) => [member, formatScore(score)]) : items.map(([member]) => member)
}

export const sortedSetCommands: CommandSpec[] = [
  { name: 'zadd', arity: -4, write: true, handler: zadd },
  { name: 'zrem', arity: -3, write: true, handler: zrem },
  { name: 'zrange', arity: -4, handler: zrange },
  {
    name: 'zscore',
    arity: 3,
    handler: (ctx) => {
      const score = lookupTyped(ctx, ctx.argv[1]!, 'zset')?.scores.get(ctx.argv[2]!)
      return score === undefined ? null : formatScore(score)
    },
  },
  {
    name: 'zrank',
    arity: 3,
    handler: (ctx) => {
      const zset = lookupTyped(ctx, ctx.argv[1]!, 'zset')
      const score = zset?.scores.get(ctx.argv[2]!)
      return zset && score !== undefined ? (zset.ordered.rank(score, ctx.argv[2]!) ?? null) : null
    },
  },
  { name: 'zcard', arity: 2, handler: (ctx) => lookupTyped(ctx, ctx.argv[1]!, 'zset')?.scores.size ?? 0 },
]
