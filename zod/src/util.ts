/**
 * Small helpers shared by the schemas, checks and error formatting.
 */
import type { ParsePayload } from './core.ts'
import type { ErrorMap, RawIssue } from './errors.ts'

export type Primitive = string | number | bigint | boolean | symbol | null | undefined

/**
 * Turns an intersection like `{ a: 1 } & { b?: 2 }` into one object type.
 * The `& {}` makes editors show the resulting properties instead of the alias.
 */
export type Flatten<T> = { [K in keyof T]: T[K] } & {}

export type NoUndefined<T> = T extends undefined ? never : T

/**
 * The name of a value's type, as shown in messages: `"null"`, `"array"`,
 * `"NaN"`, `"Date"`... `typeof` alone would say `"object"` for most of them.
 */
export function parsedType(data: unknown): string {
  switch (typeof data) {
    case 'number':
      return Number.isFinite(data) ? 'number' : String(data) // "NaN", "Infinity"
    case 'object': {
      if (data === null) return 'null'
      if (Array.isArray(data)) return 'array'
      const proto: unknown = Object.getPrototypeOf(data)
      if (proto !== Object.prototype && proto !== null && data.constructor) return data.constructor.name
      return 'object'
    }
    default:
      return typeof data
  }
}

/** Any non-null, non-array object. Class instances count: zod reads their own enumerable keys. */
export function isObject(data: unknown): data is Record<PropertyKey, unknown> {
  return typeof data === 'object' && data !== null && !Array.isArray(data)
}

export function stringifyPrimitive(value: unknown): string {
  if (typeof value === 'bigint') return `${value}n`
  if (typeof value === 'string') return JSON.stringify(value)
  return String(value)
}

export function joinValues(values: readonly unknown[], separator: string): string {
  return values.map(stringifyPrimitive).join(separator)
}

/**
 * Whether the payload has an issue that should stop the remaining checks.
 *
 * Type errors abort (there is no point testing the length of a number).
 * Check failures carry `continue: true`, so the next checks still run and the
 * user sees every problem at once.
 */
export function aborted(payload: ParsePayload, startIndex = 0): boolean {
  if (payload.aborted) return true
  for (let i = startIndex; i < payload.issues.length; i++) {
    if (payload.issues[i]?.continue !== true) return true
  }
  return false
}

/**
 * Moves a child's issues into its parent, adding the child's key in front of
 * each path. Paths are built from the inside out, one level per container,
 * so a child never needs to know where it is.
 */
export function pushPrefixed(target: RawIssue[], key: PropertyKey, issues: RawIssue[]): void {
  for (const issue of issues) {
    issue.path ??= []
    issue.path.unshift(key)
    target.push(issue)
  }
}

/** What a schema or check factory accepts as its last argument: a message, or options. */
export type Params<Extra extends object = object> = string | ({ error?: string | ErrorMap | undefined } & Extra)

/** Turns `'Too short'` or `{ error: 'Too short' }` into `{ error: () => 'Too short' }`. */
export function normalizeParams<Extra extends object>(
  params: Params<Extra> | undefined,
): Partial<Extra> & { error?: ErrorMap } {
  if (params === undefined) return {}
  const { error, ...rest } = typeof params === 'string' ? { error: params } : params
  const result: Record<string, unknown> = rest
  if (error !== undefined) result.error = typeof error === 'string' ? () => error : error
  return result as Partial<Extra> & { error?: ErrorMap }
}

/**
 * Defines a property computed on first read, then cached. Schemas use it for
 * anything that reads other schemas, such as the discriminator map of a union.
 * Doing that work in the constructor would break recursive schemas, whose
 * children do not exist yet when the parent is created.
 */
export function defineLazy<T extends object, K extends PropertyKey, V>(target: T, key: K, getter: () => V): void {
  Object.defineProperty(target, key, {
    configurable: true,
    enumerable: true,
    get() {
      const value = getter()
      Object.defineProperty(target, key, { value, configurable: true, enumerable: true })
      return value
    },
  })
}

/** For `JSON.stringify`: bigints would throw otherwise. */
export function jsonStringifyReplacer(_key: string, value: unknown): unknown {
  return typeof value === 'bigint' ? value.toString() : value
}
