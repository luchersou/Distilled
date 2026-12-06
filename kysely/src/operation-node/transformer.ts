/**
 * A visitor that rebuilds the tree, node by node.
 *
 * By default it produces an identical copy. Subclasses override a single hook
 * (here `transformIdentifier`, or `transformNode` for anything else) to change
 * one kind of node, and the walk takes care of rebuilding every parent above
 * it. Because nodes are immutable, "changing" a node always means building a
 * new one — the original query is never touched.
 *
 * This is how plugins work: they receive the finished tree right before
 * compilation and return a transformed one.
 */
import { freeze, type IdentifierNode, type OperationNode } from './nodes.ts'

export class OperationNodeTransformer {
  transformNode<T extends OperationNode>(node: T): T {
    return this.#transform(node) as T
  }

  /** Override to rewrite table, column and alias names. */
  protected transformIdentifier(node: IdentifierNode): IdentifierNode {
    return node
  }

  #transform(node: OperationNode): OperationNode {
    switch (node.kind) {
      case 'IdentifierNode':
        return this.transformIdentifier(node)

      // Leaves without children: nothing to rebuild.
      case 'SelectAllNode':
      case 'ValueNode':
      case 'DefaultInsertValueNode':
        return node

      case 'TableNode':
        return freeze({ ...node, table: this.transformNode(node.table) })
      case 'ColumnNode':
        return freeze({ ...node, column: this.transformNode(node.column) })
      case 'ReferenceNode':
        return freeze({
          ...node,
          table: this.#optional(node.table),
          column: this.transformNode(node.column),
        })
      case 'AliasNode':
        return freeze({
          ...node,
          node: this.transformNode(node.node),
          alias: this.transformNode(node.alias),
        })
      case 'ValueListNode':
        return freeze({ ...node, values: this.#list(node.values) })
      case 'BinaryOperationNode':
        return freeze({
          ...node,
          left: this.transformNode(node.left),
          right: this.transformNode(node.right),
        })
      case 'AndNode':
        return freeze({
          ...node,
          left: this.transformNode(node.left),
          right: this.transformNode(node.right),
        })
      case 'WhereNode':
        return freeze({ ...node, where: this.transformNode(node.where) })
      case 'JoinNode':
        return freeze({
          ...node,
          table: this.transformNode(node.table),
          on: this.transformNode(node.on),
        })
      case 'OrderByItemNode':
        return freeze({ ...node, orderBy: this.transformNode(node.orderBy) })
      case 'LimitNode':
        return freeze({ ...node, limit: this.transformNode(node.limit) })
      case 'ReturningNode':
        return freeze({ ...node, selections: this.#list(node.selections) })
      case 'ColumnUpdateNode':
        return freeze({
          ...node,
          column: this.transformNode(node.column),
          value: this.transformNode(node.value),
        })
      case 'ValuesNode':
        return freeze({ ...node, rows: freeze(node.rows.map((row) => this.#list(row))) })

      case 'SelectQueryNode':
        return freeze({
          ...node,
          from: this.transformNode(node.from),
          selections: this.#optionalList(node.selections),
          joins: this.#optionalList(node.joins),
          where: this.#optional(node.where),
          orderBy: this.#optionalList(node.orderBy),
          limit: this.#optional(node.limit),
        })
      case 'InsertQueryNode':
        return freeze({
          ...node,
          into: this.transformNode(node.into),
          columns: this.#optionalList(node.columns),
          values: this.#optional(node.values),
          returning: this.#optional(node.returning),
        })
      case 'UpdateQueryNode':
        return freeze({
          ...node,
          table: this.transformNode(node.table),
          updates: this.#optionalList(node.updates),
          where: this.#optional(node.where),
          returning: this.#optional(node.returning),
        })
      case 'DeleteQueryNode':
        return freeze({
          ...node,
          from: this.transformNode(node.from),
          where: this.#optional(node.where),
          returning: this.#optional(node.returning),
        })
    }
  }

  #optional<T extends OperationNode>(node: T | undefined): T | undefined {
    return node && this.transformNode(node)
  }

  #list<T extends OperationNode>(nodes: ReadonlyArray<T>): ReadonlyArray<T> {
    return freeze(nodes.map((node) => this.transformNode(node)))
  }

  #optionalList<T extends OperationNode>(
    nodes: ReadonlyArray<T> | undefined,
  ): ReadonlyArray<T> | undefined {
    return nodes && this.#list(nodes)
  }
}
