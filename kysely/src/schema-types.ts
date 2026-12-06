/**
 * Types used to *describe* a database schema.
 *
 * The user writes one `Database` interface (table name -> row shape) and every
 * query is checked against it. A single row shape is not enough, though: the
 * `id` column is a `number` when you read it, but you should be allowed to
 * omit it when inserting (the database generates it). So a column may carry
 * three types at once — one for SELECT, one for INSERT and one for UPDATE.
 */

// A brand that exists only at the type level. Using a `unique symbol` key
// means no real value can ever accidentally look like a `ColumnType`.
declare const columnTypeBrand: unique symbol

/**
 * A column whose type differs depending on the operation.
 * `S` is what you read, `I` what you insert, `U` what you update.
 */
export interface ColumnType<S, I = S, U = I> {
  readonly [columnTypeBrand]: { select: S; insert: I; update: U }
}

/** A column filled in by the database (auto-increment ids, defaults...). */
export type Generated<T> = ColumnType<T, T | undefined, T>

export type SelectType<T> = T extends ColumnType<infer S, any, any> ? S : T
export type InsertType<T> = T extends ColumnType<any, infer I, any> ? I : T
export type UpdateType<T> = T extends ColumnType<any, any, infer U> ? U : T

/** Flattens intersections so editors show `{ a: 1; b: 2 }` instead of `A & B`. */
export type Simplify<T> = { [K in keyof T]: T[K] } & {}

/** The row as it comes back from a SELECT. */
export type Selectable<Row> = Simplify<{ [K in keyof Row]: SelectType<Row[K]> }>

// A column may be omitted on INSERT when the database can fill it in:
// either it is generated (`undefined` allowed) or it is nullable.
type IsOptionalOnInsert<T> = undefined extends InsertType<T>
  ? true
  : null extends InsertType<T>
    ? true
    : false

type OptionalInsertKeys<Row> = {
  [K in keyof Row]: IsOptionalOnInsert<Row[K]> extends true ? K : never
}[keyof Row]

type RequiredInsertKeys<Row> = Exclude<keyof Row, OptionalInsertKeys<Row>>

/** The object accepted by `insertInto(table).values(...)`. */
export type Insertable<Row> = Simplify<
  { [K in RequiredInsertKeys<Row>]: InsertType<Row[K]> } & {
    [K in OptionalInsertKeys<Row>]?: InsertType<Row[K]>
  }
>

/** The object accepted by `updateTable(table).set(...)`: every column optional. */
export type Updateable<Row> = Simplify<{ [K in keyof Row]?: UpdateType<Row[K]> }>
