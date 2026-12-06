/**
 * Values stored in the keyspace.
 *
 * Every value has a *type* (what commands see: string, list, hash...) and an
 * *encoding* (how it is laid out in memory). The two are independent: a hash
 * with three small fields is stored as a flat array of pairs ("listpack"),
 * which is compact and cache-friendly, and silently converted to a real hash
 * table once it grows past a threshold, when O(n) scans start to hurt.
 * `OBJECT ENCODING key` exposes the current choice.
 *
 * In this model:
 *   string -> 'int' | 'embstr' | 'raw'   (same JS string; the name mirrors Redis)
 *   list   -> 'array'                    (Redis uses listpack / quicklist)
 *   hash   -> 'listpack' -> 'hashtable'  (real conversion)
 *   set    -> 'intset'   -> 'hashtable'  (real conversion)
 *   zset   -> 'skiplist'                 (dict + skiplist; Redis starts small ones as listpack)
 */
import type { Dict } from './dict.ts'
import type { SkipList } from './skiplist.ts'

export interface StringObject {
  readonly type: 'string'
  value: string
}

export interface ListObject {
  readonly type: 'list'
  /** Shifting a JS array is O(n); Redis's quicklist makes both ends O(1). Fine for a model. */
  readonly items: string[]
}

export interface HashObject {
  readonly type: 'hash'
  value:
    | { encoding: 'listpack'; pairs: Array<[field: string, value: string]> }
    | { encoding: 'hashtable'; dict: Dict<string> }
}

export interface SetObject {
  readonly type: 'set'
  value: { encoding: 'intset'; ints: number[] } | { encoding: 'hashtable'; dict: Dict<true> }
}

/**
 * Two indexes over the same data: the dict answers "score of member?" in
 * O(1), the skiplist answers "members by rank/score order" in O(log n).
 */
export interface SortedSetObject {
  readonly type: 'zset'
  readonly scores: Dict<number>
  readonly ordered: SkipList
}

export type RedisObject = StringObject | ListObject | HashObject | SetObject | SortedSetObject

export type RedisType = RedisObject['type']

/** Thresholds for switching to the bigger encoding (Redis config names in comments). */
export interface EncodingLimits {
  /** hash-max-listpack-entries */
  readonly hashMaxListpackEntries: number
  /** hash-max-listpack-value */
  readonly hashMaxListpackValue: number
  /** set-max-intset-entries */
  readonly setMaxIntsetEntries: number
}

export const DEFAULT_ENCODING_LIMITS: EncodingLimits = {
  hashMaxListpackEntries: 128,
  hashMaxListpackValue: 64,
  setMaxIntsetEntries: 512,
}

/** Strings up to this many bytes are allocated together with their header in Redis. */
const EMBSTR_MAX_BYTES = 44

export function encodingOf(object: RedisObject): string {
  switch (object.type) {
    case 'string':
      if (isCanonicalInteger(object.value)) return 'int'
      return Buffer.byteLength(object.value) <= EMBSTR_MAX_BYTES ? 'embstr' : 'raw'
    case 'list':
      return 'array'
    case 'hash':
    case 'set':
      return object.value.encoding
    case 'zset':
      return 'skiplist'
  }
}

/** True for strings Redis would store as a 64-bit integer: `'42'`, not `'042'` or `'+42'`. */
export function isCanonicalInteger(text: string): boolean {
  if (!/^(0|-?[1-9]\d*)$/.test(text) || text.length > 20) return false
  const value = BigInt(text)
  return value >= -(2n ** 63n) && value < 2n ** 63n
}
