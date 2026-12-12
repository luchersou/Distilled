/**
 * Deep equality, as Jest defines it (Vitest ships a copy in @vitest/expect).
 *
 *   toEqual        recursive, ignores properties that are `undefined`,
 *                  ignores which class built an object
 *   toStrictEqual  also compares classes, `undefined` properties and sparse arrays
 *   toMatchObject  the expected object may be a subset of the actual one
 *
 * Asymmetric matchers (`expect.any(Number)`) are checked first, on either
 * side: they decide for themselves. Custom testers (`expect.addEqualityTesters`
 * and the subset tester below) may decide before the default rules do.
 */
import { isAsymmetric } from '../utils/display.ts'

/** Returns true or false to decide, undefined to let the next rule decide. */
export type Tester = (a: unknown, b: unknown, customTesters: Tester[]) => boolean | undefined

const className = (value: unknown) => Object.prototype.toString.call(value)
export const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null

export function equals(a: unknown, b: unknown, customTesters: Tester[] = [], strictCheck = false): boolean {
  return eq(a, b, [], [], customTesters, strictCheck)
}

function eq(a: any, b: any, aStack: unknown[], bStack: unknown[], testers: Tester[], strict: boolean): boolean {
  if (isAsymmetric(a)) return a.asymmetricMatch(b)
  if (isAsymmetric(b)) return b.asymmetricMatch(a)
  for (const tester of testers) {
    const result = tester(a, b, testers)
    if (result !== undefined) return result
  }
  if (a instanceof Error && b instanceof Error) return a.name === b.name && a.message === b.message
  if (Object.is(a, b)) return true
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false
  const name = className(a)
  if (name !== className(b)) return false
  if (name === '[object Date]') return Object.is(a.getTime(), b.getTime())
  if (name === '[object RegExp]') return a.source === b.source && a.flags === b.flags
  if (name === '[object Number]' || name === '[object String]' || name === '[object Boolean]') return Object.is(a.valueOf(), b.valueOf())

  // Cycles: if we are already comparing this pair further up, assume equal.
  const seen = aStack.indexOf(a)
  if (seen !== -1) return bStack[seen] === b
  aStack.push(a)
  bStack.push(b)
  try {
    if (strict && Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false
    if (a instanceof Map) {
      if (a.size !== b.size) return false
      for (const [key, value] of a) {
        // Keys are found by identity first, then (for object keys) by equality.
        let entry = b.has(key) ? [key, b.get(key)] : undefined
        entry ??= [...b].find(([k]: [unknown]) => eq(key, k, aStack, bStack, testers, strict))
        if (!entry || !eq(value, entry[1], aStack, bStack, testers, strict)) return false
      }
      return true
    }
    if (a instanceof Set) {
      if (a.size !== b.size) return false
      for (const value of a) if (!b.has(value) && ![...b].some((v) => eq(value, v, aStack, bStack, testers, strict))) return false
      return true
    }
    if (Array.isArray(a) && a.length !== b.length) return false
    const aKeys = keys(a, strict)
    const bKeys = keys(b, strict)
    if (aKeys.length !== bKeys.length) return false
    for (const key of aKeys) {
      if (!bKeys.includes(key)) return false
      if (!eq(a[key], b[key], aStack, bStack, testers, strict)) return false
    }
    return true
  } finally {
    aStack.pop()
    bStack.pop()
  }
}

/** Own enumerable keys and symbols; without `strict`, those whose value is `undefined` do not count. */
function keys(obj: Record<PropertyKey, unknown>, strict: boolean): PropertyKey[] {
  const all: PropertyKey[] = [
    ...Object.keys(obj),
    ...Object.getOwnPropertySymbols(obj).filter((s) => Object.getOwnPropertyDescriptor(obj, s)?.enumerable),
  ]
  return strict ? all : all.filter((key) => obj[key as string] !== undefined)
}

/**
 * The tester behind `toMatchObject` and `objectContaining`: an object
 * matches when every property of the expected object matches, whatever else
 * it has. Arrays must still have the same length.
 */
export const subsetEquality: Tester = (object, subset, customTesters) => {
  const seen = new WeakMap<object, unknown>()
  const inner = (object: unknown, subset: unknown): boolean | undefined => {
    if (!isObject(object) || !isObject(subset) || Array.isArray(subset) || isAsymmetric(subset)) return undefined
    if (subset instanceof Date || subset instanceof RegExp || subset instanceof Map || subset instanceof Set || subset instanceof Error) return undefined
    if (seen.has(subset)) return seen.get(subset) === object
    seen.set(subset, object)
    const testers = [...customTesters.filter((t) => t !== subsetEquality), subsetTester]
    return Object.keys(subset).every(
      (key) => isObject(object) && key in object && equals(object[key], subset[key], testers),
    )
  }
  const subsetTester: Tester = (a, b) => inner(a, b)
  return inner(object, subset)
}

/** `a.b[0].c`, or `['a', 'b', 0, 'c']`: how `toHaveProperty` walks an object. */
export function getPath(object: unknown, path: string | (string | number)[]): { found: boolean; value: unknown } {
  const parts = Array.isArray(path) ? path : path.replace(/\[(\w+)\]/g, '.$1').split('.').filter(Boolean)
  let current: any = object
  for (const part of parts) {
    if (current === null || current === undefined || !(part in Object(current))) return { found: false, value: undefined }
    current = current[part]
  }
  return { found: true, value: current }
}
