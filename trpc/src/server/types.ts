/**
 * Type-level helpers shared by the server and the client.
 *
 * tRPC's whole promise is in this file's spirit: the server's types *are* the
 * API contract. Nothing is generated. The client imports `typeof appRouter`
 * (a type only, erased at runtime) and every input and output flows from it.
 */

export type MaybePromise<T> = T | Promise<T>

/** Flattens an intersection so editors show `{ a: 1; b: 2 }`, not `A & B`. */
export type Simplify<T> = T extends readonly unknown[] | Date ? T : { [K in keyof T]: T[K] } & {}

/** `T` with the keys of `U` replaced by `U`'s: how middlewares extend `ctx`. */
export type Overwrite<T, U> = T extends unknown ? (U extends unknown ? Omit<T, keyof U> & U : never) : never

/**
 * "Not set yet". A procedure builder starts with its input and output
 * unset; `.input()` and `.output()` replace the marker. A unique symbol
 * cannot collide with any real type, unlike `undefined` or `unknown`.
 */
declare const unsetMarker: unique symbol
export type UnsetMarker = typeof unsetMarker

export type DefaultValue<TValue, TFallback> = TValue extends UnsetMarker ? TFallback : TValue

/** Chained `.input()` calls merge: `{ id }` then `{ title }` gives `{ id; title }`. */
export type IntersectIfDefined<TA, TB> = TA extends UnsetMarker
  ? TB
  : TB extends UnsetMarker
    ? TA
    : Simplify<TA & TB>

export type inferAsyncIterableYield<T> = T extends AsyncIterable<infer U> ? U : T

/**
 * What a value becomes after `JSON.stringify` and `JSON.parse`. Without a
 * transformer the client receives JSON, so a `Date` the resolver returns
 * arrives as a `string`, and the client's types say so.
 */
export type Serialize<T> = T extends string | number | boolean | null
  ? T
  : T extends { toJSON(): infer R }
    ? R
    : T extends undefined | ((...args: never[]) => unknown) | symbol | bigint
      ? never
      : T extends Map<unknown, unknown> | Set<unknown>
        ? Record<string, never>
        : T extends readonly (infer U)[]
          ? Serialize<U>[]
          : T extends object
            ? { [K in keyof T as T[K] extends (...args: never[]) => unknown ? never : K]: Serialize<T[K]> }
            : never

export function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && !Array.isArray(value) && typeof value === 'object'
}

export function isAsyncIterable<T>(value: unknown): value is AsyncIterable<T> {
  return isObject(value) && Symbol.asyncIterator in value
}
