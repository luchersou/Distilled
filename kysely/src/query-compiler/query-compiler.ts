/**
 * Turns an operation node tree into SQL text plus a parameter list.
 *
 * The compiler is a visitor: one method per node kind, each appending its
 * piece of SQL. It holds the parts that are the same in every dialect (the
 * shape of a SELECT, of a WHERE...). The parts that differ are small
 * protected hooks — `quoteIdentifier`, `parameterPlaceholder`,
 * `visitDefaultInsertValue` — that dialect compilers override. A dialect
 * therefore only describes how it is *different*, not the whole grammar.
 */
import type {
  AliasNode,
  BinaryOperationNode,
  OperationNode,
  RootOperationNode,
  SelectQueryNode,
  InsertQueryNode,
  UpdateQueryNode,
  DeleteQueryNode,
  ReturningNode,
  ValueNode,
} from '../operation-node/nodes.ts'

/**
 * The compiler's output, ready to hand to a driver.
 *
 * `O` is the row type the query will produce. It is a phantom type (no field
 * uses it) so a compiled query keeps the result type its builder inferred.
 */
export interface CompiledQuery<O = unknown> {
  readonly sql: string
  readonly parameters: ReadonlyArray<unknown>
  /** The (possibly plugin-transformed) tree this SQL was produced from. */
  readonly query: RootOperationNode
  /** @internal phantom field carrying the result row type. */
  readonly __row?: O
}

export class QueryCompiler {
  // One compiler instance is created per dialect and reused for every query.
  // That is safe because compilation is synchronous: the state below is reset
  // at the start of each `compileQuery` and no other query can interleave.
  #sql = ''
  #parameters: unknown[] = []

  compileQuery<O = unknown>(node: RootOperationNode): CompiledQuery<O> {
    this.#sql = ''
    this.#parameters = []
    this.visitNode(node)
    return Object.freeze({
      sql: this.#sql,
      parameters: Object.freeze([...this.#parameters]),
      query: node,
    })
  }

  // -------------------------------------------------------------------------
  // Dialect hooks
  // -------------------------------------------------------------------------

  /** `first_name` -> `"first_name"`. Quoting lets identifiers be keywords. */
  protected quoteIdentifier(name: string): string {
    return `"${name.replaceAll('"', '""')}"`
  }

  /** The placeholder for the n-th (1-based) parameter. */
  protected parameterPlaceholder(_index: number): string {
    return '?'
  }

  protected visitDefaultInsertValue(): void {
    this.append('default')
  }

  // -------------------------------------------------------------------------
  // Output helpers
  // -------------------------------------------------------------------------

  protected append(sql: string): void {
    this.#sql += sql
  }

  protected appendParameter(value: unknown): void {
    this.#parameters.push(value)
    this.append(this.parameterPlaceholder(this.#parameters.length))
  }

  protected visitList(nodes: ReadonlyArray<OperationNode>, separator = ', '): void {
    nodes.forEach((node, i) => {
      if (i > 0) this.append(separator)
      this.visitNode(node)
    })
  }

  // -------------------------------------------------------------------------
  // The visitor
  // -------------------------------------------------------------------------

  protected visitNode(node: OperationNode): void {
    switch (node.kind) {
      case 'SelectQueryNode':
        return this.visitSelectQuery(node)
      case 'InsertQueryNode':
        return this.visitInsertQuery(node)
      case 'UpdateQueryNode':
        return this.visitUpdateQuery(node)
      case 'DeleteQueryNode':
        return this.visitDeleteQuery(node)
      case 'IdentifierNode':
        return this.append(this.quoteIdentifier(node.name))
      case 'TableNode':
        return this.visitNode(node.table)
      case 'ColumnNode':
        return this.visitNode(node.column)
      case 'ReferenceNode':
        if (node.table) {
          this.visitNode(node.table)
          this.append('.')
        }
        return this.visitNode(node.column)
      case 'SelectAllNode':
        return this.append('*')
      case 'AliasNode':
        return this.visitAlias(node)
      case 'ValueNode':
        return this.visitValue(node)
      case 'ValueListNode':
        this.append('(')
        this.visitList(node.values)
        return this.append(')')
      case 'BinaryOperationNode':
        return this.visitBinaryOperation(node)
      case 'AndNode':
        this.visitNode(node.left)
        this.append(' and ')
        return this.visitNode(node.right)
      case 'WhereNode':
        this.append(' where ')
        return this.visitNode(node.where)
      case 'JoinNode':
        this.append(` ${node.joinType} `)
        this.visitNode(node.table)
        this.append(' on ')
        return this.visitNode(node.on)
      case 'OrderByItemNode':
        this.visitNode(node.orderBy)
        if (node.direction) this.append(` ${node.direction}`)
        return
      case 'LimitNode':
        this.append(' limit ')
        return this.visitNode(node.limit)
      case 'ReturningNode':
        return this.visitReturning(node)
      case 'ColumnUpdateNode':
        this.visitNode(node.column)
        this.append(' = ')
        return this.visitNode(node.value)
      case 'DefaultInsertValueNode':
        return this.visitDefaultInsertValue()
      case 'ValuesNode':
        this.append(' values ')
        node.rows.forEach((row, i) => {
          if (i > 0) this.append(', ')
          this.append('(')
          this.visitList(row)
          this.append(')')
        })
        return
    }
  }

  protected visitSelectQuery(node: SelectQueryNode): void {
    this.append('select')
    if (node.selections?.length) {
      this.append(' ')
      this.visitList(node.selections)
    }
    this.append(' from ')
    this.visitNode(node.from)
    node.joins?.forEach((join) => this.visitNode(join))
    if (node.where) this.visitNode(node.where)
    if (node.orderBy?.length) {
      this.append(' order by ')
      this.visitList(node.orderBy)
    }
    if (node.limit) this.visitNode(node.limit)
  }

  protected visitInsertQuery(node: InsertQueryNode): void {
    this.append('insert into ')
    this.visitNode(node.into)
    if (node.columns?.length) {
      this.append(' (')
      this.visitList(node.columns)
      this.append(')')
    }
    if (node.values) this.visitNode(node.values)
    if (node.returning) this.visitNode(node.returning)
  }

  protected visitUpdateQuery(node: UpdateQueryNode): void {
    this.append('update ')
    this.visitNode(node.table)
    if (node.updates?.length) {
      this.append(' set ')
      this.visitList(node.updates)
    }
    if (node.where) this.visitNode(node.where)
    if (node.returning) this.visitNode(node.returning)
  }

  protected visitDeleteQuery(node: DeleteQueryNode): void {
    this.append('delete from ')
    this.visitNode(node.from)
    if (node.where) this.visitNode(node.where)
    if (node.returning) this.visitNode(node.returning)
  }

  protected visitAlias(node: AliasNode): void {
    this.visitNode(node.node)
    this.append(' as ')
    this.visitNode(node.alias)
  }

  protected visitBinaryOperation(node: BinaryOperationNode): void {
    this.visitNode(node.left)
    this.append(` ${node.operator} `)
    this.visitNode(node.right)
  }

  protected visitReturning(node: ReturningNode): void {
    this.append(' returning ')
    this.visitList(node.selections)
  }

  protected visitValue(node: ValueNode): void {
    if (node.immediate) {
      // Only `null` is ever immediate (see parseFilter), so no escaping needed.
      this.append(node.value === null ? 'null' : String(node.value))
    } else {
      this.appendParameter(node.value)
    }
  }
}
