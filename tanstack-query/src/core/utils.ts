import type { QueryKey, Updater } from './types.ts'

/**
 * Turns a query key into the string the cache is indexed by.
 *
 * Keys are arrays of arbitrary JSON-like values, and two keys must map to
 * the same query when they are *equal*, not just identical. Object keys are
 * sorted first, so `['todos', { page: 1, done: true }]` and
 * `['todos', { done: true, page: 1 }]` produce the same hash.
 */
export function hashKey(queryKey: QueryKey): string {
  return JSON.stringify(queryKey, (_, value: unknown) =>
    isPlainObject(value)
      ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]]))
      : value,
  )
}

/**
 * True when `filter` is contained in `key`: arrays match as prefixes and
 * objects as subsets. This is what lets `invalidateQueries({ queryKey: ['todos'] })`
 * hit `['todos']`, `['todos', 1]` and `['todos', { done: true }]` at once.
 */
export function partialMatchKey(key: unknown, filter: unknown): boolean {
  if (key === filter) return true
  if (typeof key !== typeof filter) return false
  if (key && filter && typeof key === 'object' && typeof filter === 'object') {
    return Object.keys(filter).every((k) =>
      partialMatchKey((key as Record<string, unknown>)[k], (filter as Record<string, unknown>)[k]),
    )
  }
  return false
}

/**
 * Structural sharing: returns `next`, but reusing every part of `previous`
 * that is deeply equal to it.
 *
 * A refetch always produces brand new objects, even when nothing changed.
 * UI frameworks compare by reference, so without this every refetch would
 * re-render everything that uses the data. With it, unchanged subtrees keep
 * their old references — and if nothing changed at all, `previous` itself
 * is returned.
 */
export function replaceEqualDeep<T>(previous: unknown, next: T): T {
  if (previous === next) return previous as T

  const bothArrays = Array.isArray(previous) && Array.isArray(next)
  if (!bothArrays && !(isPlainObject(previous) && isPlainObject(next))) return next

  const prev = previous as Record<string, unknown>
  const nextRecord = next as Record<string, unknown>
  const nextKeys = Object.keys(nextRecord)
  const copy: Record<string, unknown> = bothArrays ? ([] as unknown as Record<string, unknown>) : {}
  let equalItems = 0

  for (const key of nextKeys) {
    copy[key] = replaceEqualDeep(prev[key], nextRecord[key])
    if (Object.hasOwn(prev, key) && copy[key] === prev[key]) equalItems++
  }

  const sameSize = Object.keys(prev).length === nextKeys.length
  return (sameSize && equalItems === nextKeys.length ? previous : copy) as T
}

/** Shallow comparison, used to skip notifying observers when nothing visible changed. */
export function shallowEqualObjects(a: object | undefined, b: object): boolean {
  if (!a) return false
  const aRecord = a as Record<string, unknown>
  const bRecord = b as Record<string, unknown>
  const keys = Object.keys(bRecord)
  return keys.length === Object.keys(aRecord).length && keys.every((key) => aRecord[key] === bRecord[key])
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

/** Milliseconds until data written at `updatedAt` becomes stale (0 if it already is). */
export function timeUntilStale(updatedAt: number, staleTime: number): number {
  return Math.max(updatedAt + staleTime - Date.now(), 0)
}

export function functionalUpdate<TInput, TOutput>(updater: Updater<TInput, TOutput>, input: TInput): TOutput {
  return typeof updater === 'function' ? (updater as (input: TInput) => TOutput)(input) : updater
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export function noop(): void {}
