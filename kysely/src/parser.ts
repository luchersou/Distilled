/**
 * Runtime parsing: turns the builder's string/object arguments into nodes.
 *
 * This is the runtime twin of type-utils.ts. The types already guarantee the
 * strings are well formed, so the parsing here can stay naive (split on `.`
 * and ` as `) without validation.
 */
import {
  freeze,
  type AliasNode,
  type BinaryOperationNode,
  type ColumnNode,
  type ColumnUpdateNode,
  type DefaultInsertValueNode,
  type IdentifierNode,
  type ReferenceNode,
  type TableNode,
  type ValueListNode,
  type ValueNode,
  type ValuesNode,
} from './operation-node/nodes.ts'

export function parseIdentifier(name: string): IdentifierNode {
  return freeze({ kind: 'IdentifierNode', name })
}

export function parseTable(name: string): TableNode {
  return freeze({ kind: 'TableNode', table: parseIdentifier(name) })
}

export function parseColumn(name: string): ColumnNode {
  return freeze({ kind: 'ColumnNode', column: parseIdentifier(name) })
}

/** `'person.id'` -> table + column, `'id'` -> column only. */
export function parseReference(ref: string): ReferenceNode {
  const dot = ref.indexOf('.')
  if (dot === -1) {
    return freeze({ kind: 'ReferenceNode', column: parseColumn(ref) })
  }
  return freeze({
    kind: 'ReferenceNode',
    table: parseTable(ref.slice(0, dot)),
    column: parseColumn(ref.slice(dot + 1)),
  })
}

/** `'person.age as years'` -> AliasNode, `'age'` -> ReferenceNode. */
export function parseSelectExpression(expr: string): ReferenceNode | AliasNode {
  const [ref, alias] = expr.split(' as ')
  const reference = parseReference(ref!)
  if (alias === undefined) {
    return reference
  }
  return freeze({ kind: 'AliasNode', node: reference, alias: parseIdentifier(alias) })
}

export function parseValue(value: unknown): ValueNode {
  return freeze({ kind: 'ValueNode', value })
}

/** `where(column, operator, value)` -> BinaryOperationNode. */
export function parseFilter(lhs: string, operator: string, rhs: unknown): BinaryOperationNode {
  let right: ValueNode | ValueListNode
  if (operator === 'in' || operator === 'not in') {
    right = freeze({
      kind: 'ValueListNode',
      values: (rhs as ReadonlyArray<unknown>).map(parseValue),
    })
  } else if (operator === 'is' || operator === 'is not') {
    // `is ?` with a null parameter is rejected by Postgres; print `null` literally.
    right = freeze({ kind: 'ValueNode', value: rhs, immediate: true })
  } else {
    right = parseValue(rhs)
  }
  return freeze({ kind: 'BinaryOperationNode', left: parseReference(lhs), operator, right })
}

/** `innerJoin(table, 'a.x', 'b.y')` -> `"a"."x" = "b"."y"`. */
export function parseJoinCondition(left: string, right: string): BinaryOperationNode {
  return freeze({
    kind: 'BinaryOperationNode',
    left: parseReference(left),
    operator: '=',
    right: parseReference(right),
  })
}

/**
 * INSERT rows -> a column list plus a VALUES matrix.
 *
 * Rows of a multi-row insert may provide different columns. SQL needs one
 * column list for all of them, so we take the union of all keys and fill the
 * gaps with a DefaultInsertValueNode. `undefined` counts as "not provided".
 */
export function parseInsertValues(rows: ReadonlyArray<Record<string, unknown>>): {
  columns: ReadonlyArray<ColumnNode>
  values: ValuesNode
} {
  const columnNames: string[] = []
  for (const row of rows) {
    for (const [key, value] of Object.entries(row)) {
      if (value !== undefined && !columnNames.includes(key)) {
        columnNames.push(key)
      }
    }
  }

  const defaultValue: DefaultInsertValueNode = freeze({ kind: 'DefaultInsertValueNode' })
  const matrix = rows.map((row) =>
    freeze(columnNames.map((name) => (row[name] === undefined ? defaultValue : parseValue(row[name])))),
  )

  return {
    columns: freeze(columnNames.map(parseColumn)),
    values: freeze({ kind: 'ValuesNode', rows: freeze(matrix) }),
  }
}

/** `set({ age: 30 })` -> `"age" = ?`. */
export function parseUpdates(updates: Record<string, unknown>): ReadonlyArray<ColumnUpdateNode> {
  return Object.entries(updates)
    .filter(([, value]) => value !== undefined)
    .map(([column, value]) =>
      freeze({ kind: 'ColumnUpdateNode', column: parseColumn(column), value: parseValue(value) }),
    )
}

/** Lets APIs accept either one item or a list of them. */
export function toArray<T>(value: T | ReadonlyArray<T>): ReadonlyArray<T> {
  return (Array.isArray(value) ? value : [value]) as ReadonlyArray<T>
}
