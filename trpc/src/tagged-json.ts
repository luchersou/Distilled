/**
 * A tiny data transformer, standing in for superjson. Not part of tRPC,
 * which ships no transformer: apps install superjson (or devalue) and pass
 * it to `initTRPC.create({ transformer })` and to their links.
 *
 * It turns values JSON cannot hold into tagged objects and back:
 *
 *   new Date(0)          ⇄ { "$t": "Date", "v": "1970-01-01T00:00:00.000Z" }
 *   new Map([['a', 1]])  ⇄ { "$t": "Map", "v": [["a", 1]] }
 *   new Set([1])         ⇄ { "$t": "Set", "v": [1] }
 *   10n                  ⇄ { "$t": "bigint", "v": "10" }
 *   undefined            ⇄ { "$t": "undefined" }
 *
 * A plain object that happens to have a `$t` key is wrapped too, so the
 * encoding is never ambiguous.
 */
import type { DataTransformer } from './server/transformer.ts'

type Tagged = { $t: string; v?: unknown }

function encode(value: unknown): unknown {
  if (value === undefined) return { $t: 'undefined' }
  if (typeof value === 'bigint') return { $t: 'bigint', v: value.toString() }
  if (value instanceof Date) return { $t: 'Date', v: value.toISOString() }
  if (value instanceof Map) return { $t: 'Map', v: [...value].map(([k, v]) => [encode(k), encode(v)]) }
  if (value instanceof Set) return { $t: 'Set', v: [...value].map(encode) }
  if (Array.isArray(value)) return value.map(encode)
  if (value !== null && typeof value === 'object') {
    const out = Object.fromEntries(Object.entries(value).map(([k, v]) => [k, encode(v)]))
    return '$t' in value ? { $t: 'Object', v: out } : out
  }
  return value
}

function decode(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(decode)
  if (value === null || typeof value !== 'object') return value
  if ('$t' in value) {
    const { $t, v } = value as Tagged
    switch ($t) {
      case 'undefined':
        return undefined
      case 'bigint':
        return BigInt(v as string)
      case 'Date':
        return new Date(v as string)
      case 'Map':
        return new Map((v as [unknown, unknown][]).map(([k, val]) => [decode(k), decode(val)]))
      case 'Set':
        return new Set((v as unknown[]).map(decode))
      case 'Object':
        return Object.fromEntries(Object.entries(v as object).map(([k, val]) => [k, decode(val)]))
    }
  }
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, decode(v)]))
}

// A missing input stays missing (no `input=` in the URL); undefined inside a value is tagged.
export const taggedJSON: DataTransformer = {
  serialize: (value) => (value === undefined ? undefined : encode(value)),
  deserialize: decode,
}
