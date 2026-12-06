import type { QueryResult } from '../dialect/dialect.ts'
import { createReturning, freeze, type InsertQueryNode } from '../operation-node/nodes.ts'
import { parseInsertValues, parseSelectExpression, toArray } from '../parser.ts'
import type { Insertable } from '../schema-types.ts'
import type { SelectExpression, Selection } from '../type-utils.ts'
import { QueryBuilderBase } from './query-builder-base.ts'
import type { InsertResult, ReturningRow } from './results.ts'

/**
 * Builds an INSERT into table `T`.
 *
 * `O` starts as `InsertResult` (counts) and becomes the selected row shape
 * once `returning` is called.
 */
export class InsertQueryBuilder<DB, T extends keyof DB, O> extends QueryBuilderBase<
  O,
  InsertQueryNode
> {
  /**
   * `Insertable` makes generated and nullable columns optional and every
   * other column required, so forgetting a NOT NULL column is a type error.
   */
  values(rows: Insertable<DB[T]> | ReadonlyArray<Insertable<DB[T]>>): InsertQueryBuilder<DB, T, O> {
    const { columns, values } = parseInsertValues(
      toArray(rows) as ReadonlyArray<Record<string, unknown>>,
    )
    return this.#next({ ...this.node, columns, values })
  }

  returning<SE extends SelectExpression<DB, T>>(
    selections: SE | ReadonlyArray<SE>,
  ): InsertQueryBuilder<DB, T, ReturningRow<O, Selection<DB, T, SE>>> {
    return this.#next({
      ...this.node,
      returning: createReturning(this.node.returning, toArray(selections).map(parseSelectExpression)),
    })
  }

  protected override toResultRows(result: QueryResult<O>): O[] {
    if (this.node.returning) {
      return [...result.rows]
    }
    // Without RETURNING, `O` is still `InsertResult` (see the class docs).
    const counts: InsertResult = { insertId: result.insertId, numInsertedRows: result.numAffectedRows }
    return [counts as O]
  }

  #next<NO>(node: InsertQueryNode): InsertQueryBuilder<DB, T, NO> {
    return new InsertQueryBuilder<DB, T, NO>(this.executor, freeze(node))
  }
}
