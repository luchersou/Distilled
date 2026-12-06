import { addFilter, freeze, type SelectQueryNode } from '../operation-node/nodes.ts'
import {
  parseFilter,
  parseJoinCondition,
  parseReference,
  parseSelectExpression,
  parseTable,
  parseValue,
  toArray,
} from '../parser.ts'
import type {
  AllSelection,
  ComparisonOperator,
  ExtractColumnType,
  OperandValue,
  ReferenceExpression,
  SelectExpression,
  Selection,
  Simplify,
} from '../type-utils.ts'
import { QueryBuilderBase } from './query-builder-base.ts'

/**
 * Builds a SELECT.
 *
 * Type parameters (the builder's "type state"):
 *   DB — the database schema
 *   TB — the tables in scope; `innerJoin` adds to it
 *   O  — the result row so far; `select` adds to it
 *
 * Each method returns a builder whose type parameters reflect what the call
 * did, which is how `execute()` ends up returning exactly the selected shape.
 */
export class SelectQueryBuilder<DB, TB extends keyof DB, O> extends QueryBuilderBase<
  O,
  SelectQueryNode
> {
  select<SE extends SelectExpression<DB, TB>>(
    selections: SE | ReadonlyArray<SE>,
  ): SelectQueryBuilder<DB, TB, Simplify<O & Selection<DB, TB, SE>>> {
    return this.#next({
      ...this.node,
      selections: [...(this.node.selections ?? []), ...toArray(selections).map(parseSelectExpression)],
    })
  }

  selectAll(): SelectQueryBuilder<DB, TB, Simplify<O & AllSelection<DB, TB>>> {
    return this.#next({
      ...this.node,
      selections: [...(this.node.selections ?? []), freeze({ kind: 'SelectAllNode' })],
    })
  }

  /**
   * `T` joins the tables in scope, so both the join condition and every later
   * call can reference its columns.
   */
  innerJoin<T extends keyof DB & string>(
    table: T,
    left: ReferenceExpression<DB, TB | T>,
    right: ReferenceExpression<DB, TB | T>,
  ): SelectQueryBuilder<DB, TB | T, O> {
    const join = freeze({
      kind: 'JoinNode',
      joinType: 'inner join',
      table: parseTable(table),
      on: parseJoinCondition(left, right),
    } as const)
    return this.#next({ ...this.node, joins: [...(this.node.joins ?? []), join] })
  }

  /**
   * The value's type is computed from the column: `where('age', '>', 'x')`
   * fails to compile when `age` is a number, and `in` requires an array.
   */
  where<RE extends ReferenceExpression<DB, TB>, Op extends ComparisonOperator>(
    column: RE,
    operator: Op,
    value: OperandValue<Op, ExtractColumnType<DB, TB, RE>>,
  ): SelectQueryBuilder<DB, TB, O> {
    return this.#next({
      ...this.node,
      where: addFilter(this.node.where, parseFilter(column, operator, value)),
    })
  }

  orderBy(column: ReferenceExpression<DB, TB>, direction?: 'asc' | 'desc'): SelectQueryBuilder<DB, TB, O> {
    const item = freeze({
      kind: 'OrderByItemNode',
      orderBy: parseReference(column),
      ...(direction && { direction }),
    } as const)
    return this.#next({ ...this.node, orderBy: [...(this.node.orderBy ?? []), item] })
  }

  limit(limit: number): SelectQueryBuilder<DB, TB, O> {
    return this.#next({ ...this.node, limit: freeze({ kind: 'LimitNode', limit: parseValue(limit) }) })
  }

  /**
   * The single place a new builder is created. The new type parameters are
   * given explicitly by each caller's return type — at runtime the builder is
   * the same class, only the AST differs.
   */
  #next<NTB extends keyof DB, NO>(node: SelectQueryNode): SelectQueryBuilder<DB, NTB, NO> {
    return new SelectQueryBuilder<DB, NTB, NO>(this.executor, freeze(node))
  }
}
