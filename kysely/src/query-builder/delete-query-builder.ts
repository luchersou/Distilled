import type { QueryResult } from '../dialect/dialect.ts'
import { addFilter, createReturning, freeze, type DeleteQueryNode } from '../operation-node/nodes.ts'
import { parseFilter, parseSelectExpression, toArray } from '../parser.ts'
import type {
  ComparisonOperator,
  ExtractColumnType,
  OperandValue,
  ReferenceExpression,
  SelectExpression,
  Selection,
} from '../type-utils.ts'
import { QueryBuilderBase } from './query-builder-base.ts'
import type { DeleteResult, ReturningRow } from './results.ts'

/** Builds a DELETE from table `T`. `O` starts as `DeleteResult`. */
export class DeleteQueryBuilder<DB, T extends keyof DB, O> extends QueryBuilderBase<
  O,
  DeleteQueryNode
> {
  where<RE extends ReferenceExpression<DB, T>, Op extends ComparisonOperator>(
    column: RE,
    operator: Op,
    value: OperandValue<Op, ExtractColumnType<DB, T, RE>>,
  ): DeleteQueryBuilder<DB, T, O> {
    return this.#next({
      ...this.node,
      where: addFilter(this.node.where, parseFilter(column, operator, value)),
    })
  }

  returning<SE extends SelectExpression<DB, T>>(
    selections: SE | ReadonlyArray<SE>,
  ): DeleteQueryBuilder<DB, T, ReturningRow<O, Selection<DB, T, SE>>> {
    return this.#next({
      ...this.node,
      returning: createReturning(this.node.returning, toArray(selections).map(parseSelectExpression)),
    })
  }

  protected override toResultRows(result: QueryResult<O>): O[] {
    if (this.node.returning) {
      return [...result.rows]
    }
    const counts: DeleteResult = { numDeletedRows: result.numAffectedRows ?? 0n }
    return [counts as O]
  }

  #next<NO>(node: DeleteQueryNode): DeleteQueryBuilder<DB, T, NO> {
    return new DeleteQueryBuilder<DB, T, NO>(this.executor, freeze(node))
  }
}
