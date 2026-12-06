/**
 * Type-level parsing of the strings users pass to the query builder.
 *
 * Kysely's API is string based (`'person.first_name'`, `'age as years'`), yet
 * fully typed. That works because TypeScript template literal types can
 * *parse* those strings at compile time. Every builder carries two pieces of
 * type state:
 *
 *   DB — the whole `Database` interface (never changes)
 *   TB — the tables currently in scope (grows with `selectFrom` / joins)
 *
 * and everything below derives what is legal, and what the result looks like,
 * from those two.
 */
import type { SelectType, Simplify } from './schema-types.ts'

export type { Simplify }

/** Every column of every table in scope, unqualified: `'first_name'`. */
export type AnyColumn<DB, TB extends keyof DB> = {
  [T in TB]: keyof DB[T] & string
}[TB]

/** Every column of every table in scope, qualified: `'person.first_name'`. */
export type AnyQualifiedColumn<DB, TB extends keyof DB> = {
  [T in TB]: `${T & string}.${keyof DB[T] & string}`
}[TB]

/** A string that points at a column: `'age'` or `'person.age'`. */
export type ReferenceExpression<DB, TB extends keyof DB> =
  | AnyColumn<DB, TB>
  | AnyQualifiedColumn<DB, TB>

/** What `select` accepts: a reference, optionally aliased (`'age as years'`). */
export type SelectExpression<DB, TB extends keyof DB> =
  | ReferenceExpression<DB, TB>
  | `${ReferenceExpression<DB, TB>} as ${string}`

/**
 * The (SELECT) type of the column a reference points to.
 *
 * A qualified reference names its table directly. An unqualified one could
 * belong to any table in scope, so we take the union over all tables that
 * have a column with that name.
 */
export type ExtractColumnType<DB, TB extends keyof DB, Ref> =
  Ref extends `${infer T}.${infer C}`
    ? T extends TB
      ? C extends keyof DB[T]
        ? SelectType<DB[T][C]>
        : never
      : never
    : { [T in TB]: Ref extends keyof DB[T] ? SelectType<DB[T][Ref]> : never }[TB]

/** `'age as years'` -> `'age'` */
type StripAlias<S> = S extends `${infer E} as ${string}` ? E : S

/** The key a selection gets in the result row: alias, else column name. */
type SelectionName<S> = S extends `${string} as ${infer Alias}`
  ? Alias
  : S extends `${string}.${infer Column}`
    ? Column
    : S

/** The row type produced by selecting the expressions `SE`. */
export type Selection<DB, TB extends keyof DB, SE> = Simplify<{
  [E in SE & string as SelectionName<E>]: ExtractColumnType<DB, TB, StripAlias<E>>
}>

/** The row type produced by `selectAll()`: every column of every table in scope. */
export type AllSelection<DB, TB extends keyof DB> = Simplify<{
  [C in AnyColumn<DB, TB>]: ExtractColumnType<DB, TB, C>
}>

export type ComparisonOperator =
  | '='
  | '<>'
  | '<'
  | '<='
  | '>'
  | '>='
  | 'like'
  | 'in'
  | 'not in'
  | 'is'
  | 'is not'

/** The right-hand side `where` accepts, given the operator and column type. */
export type OperandValue<Op, T> = Op extends 'in' | 'not in'
  ? ReadonlyArray<T>
  : Op extends 'is' | 'is not'
    ? null
    : T
