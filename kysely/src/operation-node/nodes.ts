/**
 * The operation node tree (AST).
 *
 * A query builder never builds SQL strings. It builds a tree of plain, frozen
 * objects describing the query, and only the compiler turns that tree into
 * SQL. Keeping this intermediate representation gives us three things:
 *
 *  1. Dialects: the same tree can be printed as SQLite, Postgres, ... SQL.
 *  2. Plugins: a tree can be rewritten before compilation (see transformer.ts),
 *     something that is impractical with a half-built SQL string.
 *  3. Immutability for free: a builder method returns a new tree that shares
 *     every untouched subtree with the old one, so "copying" is cheap.
 *
 * Every node has a `kind` discriminant so code can `switch` on it and get
 * full type narrowing.
 */

export interface IdentifierNode {
  readonly kind: 'IdentifierNode'
  readonly name: string
}

export interface TableNode {
  readonly kind: 'TableNode'
  readonly table: IdentifierNode
}

export interface ColumnNode {
  readonly kind: 'ColumnNode'
  readonly column: IdentifierNode
}

/** A column reference, optionally qualified by its table: `"person"."id"`. */
export interface ReferenceNode {
  readonly kind: 'ReferenceNode'
  readonly table?: TableNode
  readonly column: ColumnNode
}

/** `*` */
export interface SelectAllNode {
  readonly kind: 'SelectAllNode'
}

/** `<node> as "alias"` */
export interface AliasNode {
  readonly kind: 'AliasNode'
  readonly node: ReferenceNode
  readonly alias: IdentifierNode
}

/**
 * A value supplied by the user. By default it becomes a bound parameter
 * (`?` / `$1`) — never spliced into the SQL — which is what makes the query
 * builder safe against SQL injection. `immediate` values are the exception,
 * printed literally; we only use them for the `null` in `is null`, which
 * some databases refuse to accept as a parameter.
 */
export interface ValueNode {
  readonly kind: 'ValueNode'
  readonly value: unknown
  readonly immediate?: boolean
}

/** `(?, ?, ?)` — the right-hand side of `in`. */
export interface ValueListNode {
  readonly kind: 'ValueListNode'
  readonly values: ReadonlyArray<ValueNode>
}

export interface BinaryOperationNode {
  readonly kind: 'BinaryOperationNode'
  readonly left: ReferenceNode
  readonly operator: string
  readonly right: ValueNode | ValueListNode | ReferenceNode
}

export interface AndNode {
  readonly kind: 'AndNode'
  readonly left: FilterNode
  readonly right: FilterNode
}

export type FilterNode = BinaryOperationNode | AndNode

export interface WhereNode {
  readonly kind: 'WhereNode'
  readonly where: FilterNode
}

export interface JoinNode {
  readonly kind: 'JoinNode'
  readonly joinType: 'inner join'
  readonly table: TableNode
  readonly on: BinaryOperationNode
}

export interface OrderByItemNode {
  readonly kind: 'OrderByItemNode'
  readonly orderBy: ReferenceNode
  readonly direction?: 'asc' | 'desc'
}

export interface LimitNode {
  readonly kind: 'LimitNode'
  readonly limit: ValueNode
}

export type SelectionNode = ReferenceNode | AliasNode | SelectAllNode

export interface ReturningNode {
  readonly kind: 'ReturningNode'
  readonly selections: ReadonlyArray<SelectionNode>
}

/** `"column" = ?` inside an UPDATE's `set` clause. */
export interface ColumnUpdateNode {
  readonly kind: 'ColumnUpdateNode'
  readonly column: ColumnNode
  readonly value: ValueNode
}

/**
 * Marks a column that a row of a multi-row INSERT did not provide. Its SQL
 * depends on the dialect (`default` in Postgres, `null` in SQLite, which has
 * no `default` keyword in VALUES), so it must stay a node until compilation.
 */
export interface DefaultInsertValueNode {
  readonly kind: 'DefaultInsertValueNode'
}

export interface ValuesNode {
  readonly kind: 'ValuesNode'
  readonly rows: ReadonlyArray<ReadonlyArray<ValueNode | DefaultInsertValueNode>>
}

// ---------------------------------------------------------------------------
// Root nodes: one per statement type.
// ---------------------------------------------------------------------------

export interface SelectQueryNode {
  readonly kind: 'SelectQueryNode'
  readonly from: TableNode
  readonly selections?: ReadonlyArray<SelectionNode>
  readonly joins?: ReadonlyArray<JoinNode>
  readonly where?: WhereNode
  readonly orderBy?: ReadonlyArray<OrderByItemNode>
  readonly limit?: LimitNode
}

export interface InsertQueryNode {
  readonly kind: 'InsertQueryNode'
  readonly into: TableNode
  readonly columns?: ReadonlyArray<ColumnNode>
  readonly values?: ValuesNode
  readonly returning?: ReturningNode
}

export interface UpdateQueryNode {
  readonly kind: 'UpdateQueryNode'
  readonly table: TableNode
  readonly updates?: ReadonlyArray<ColumnUpdateNode>
  readonly where?: WhereNode
  readonly returning?: ReturningNode
}

export interface DeleteQueryNode {
  readonly kind: 'DeleteQueryNode'
  readonly from: TableNode
  readonly where?: WhereNode
  readonly returning?: ReturningNode
}

export type RootOperationNode =
  | SelectQueryNode
  | InsertQueryNode
  | UpdateQueryNode
  | DeleteQueryNode

/** Every node kind. The compiler and the transformer switch over this union. */
export type OperationNode =
  | RootOperationNode
  | IdentifierNode
  | TableNode
  | ColumnNode
  | ReferenceNode
  | SelectAllNode
  | AliasNode
  | ValueNode
  | ValueListNode
  | BinaryOperationNode
  | AndNode
  | WhereNode
  | JoinNode
  | OrderByItemNode
  | LimitNode
  | ReturningNode
  | ColumnUpdateNode
  | DefaultInsertValueNode
  | ValuesNode

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Nodes are frozen so that sharing subtrees between builders is safe: no one
 * can mutate a node that another builder still points to.
 */
export function freeze<T extends object>(node: T): Readonly<T> {
  return Object.freeze(node)
}

/**
 * Adds a filter to an existing WHERE clause. Repeated `where()` calls are
 * combined with AND, building a left-leaning `AndNode` chain.
 */
export function addFilter(where: WhereNode | undefined, filter: FilterNode): WhereNode {
  return freeze({
    kind: 'WhereNode',
    where: where ? freeze({ kind: 'AndNode', left: where.where, right: filter }) : filter,
  })
}

export function createReturning(
  existing: ReturningNode | undefined,
  selections: ReadonlyArray<SelectionNode>,
): ReturningNode {
  return freeze({
    kind: 'ReturningNode',
    selections: [...(existing?.selections ?? []), ...selections],
  })
}
