import type { QueryResult } from '../dialect/dialect.ts'
import { addFilter, createReturning, freeze, type UpdateQueryNode } from '../operation-node/nodes.ts'
import { parseFilter, parseSelectExpression, parseUpdates, toArray } from '../parser.ts'
import type { Updateable } from '../schema-types.ts'
import type {
  ComparisonOperator,
  ExtractColumnType,
  OperandValue,
  ReferenceExpression,
  SelectExpression,
  Selection,
} from '../type-utils.ts'
import { QueryBuilderBase } from './query-builder-base.ts'
import type { ReturningRow, UpdateResult } from './results.ts'

/** Builds an UPDATE of table `T`. `O` starts as `UpdateResult`. */
export class UpdateQueryBuilder<DB, T extends keyof DB, O> extends QueryBuilderBase<
  O,
  UpdateQueryNode
> {
  /** Repeated calls add to the `set` list rather than replacing it. */
  set(updates: Updateable<DB[T]>): UpdateQueryBuilder<DB, T, O> {
    const parsed = parseUpdates(updates as Record<string, unknown>)
    return this.#next({ ...this.node, updates: [...(this.node.updates ?? []), ...parsed] })
  }

  where<RE extends ReferenceExpression<DB, T>, Op extends ComparisonOperator>(
    column: RE,
    operator: Op,
    value: OperandValue<Op, ExtractColumnType<DB, T, RE>>,
  ): UpdateQueryBuilder<DB, T, O> {
    return this.#next({
      ...this.node,
      where: addFilter(this.node.where, parseFilter(column, operator, value)),
    })
  }

  returning<SE extends SelectExpression<DB, T>>(
    selections: SE | ReadonlyArray<SE>,
  ): UpdateQueryBuilder<DB, T, ReturningRow<O, Selection<DB, T, SE>>> {
    return this.#next({
      ...this.node,
      returning: createReturning(this.node.returning, toArray(selections).map(parseSelectExpression)),
    })
  }

  protected override toResultRows(result: QueryResult<O>): O[] {
    if (this.node.returning) {
      return [...result.rows]
    }
    const counts: UpdateResult = { numUpdatedRows: result.numAffectedRows ?? 0n }
    return [counts as O]
  }

  #next<NO>(node: UpdateQueryNode): UpdateQueryBuilder<DB, T, NO> {
    return new UpdateQueryBuilder<DB, T, NO>(this.executor, freeze(node))
  }
}
