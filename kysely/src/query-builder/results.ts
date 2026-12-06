/**
 * What INSERT / UPDATE / DELETE return when there is no RETURNING clause:
 * there are no rows to return, so you get counts instead.
 */
import type { Simplify } from '../type-utils.ts'

export interface InsertResult {
  readonly insertId: bigint | undefined
  readonly numInsertedRows: bigint | undefined
}

export interface UpdateResult {
  readonly numUpdatedRows: bigint
}

export interface DeleteResult {
  readonly numDeletedRows: bigint
}

type CountResult = InsertResult | UpdateResult | DeleteResult

/**
 * The row type after a `returning(...)` call. The first call replaces the
 * count result with the selection; later calls extend the selection.
 */
export type ReturningRow<O, S> = O extends CountResult ? S : Simplify<O & S>
