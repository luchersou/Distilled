/**
 * Expressions to bytecode (expr.c): each expression is computed into a
 * register.
 *
 *   price * 2 > 10      Column    0 1 1        r[1] = price
 *                       Integer   2 2          r[2] = 2
 *                       Multiply  2 1 3        r[3] = r[1] * r[2]
 *                       Integer   10 4
 *                       Gt        3 4 5  C     r[5] = r[3] > r[4], NUMERIC affinity
 *
 * Where a column comes from depends on the scope: the current row of a
 * table cursor, or registers that hold a copy (the aggregate loop).
 */
import type { SqlValue } from '../record.ts'
import type { Table } from '../schema.ts'
import type { Expr } from '../sql/ast.ts'
import type { ProgramBuilder } from '../vdbe/program.ts'
import { aggregateFunctions, comparisonAffinity, scalarFunctions, type Affinity } from '../vdbe/values.ts'

export interface Scope {
  table: Table | null
  /** Emits code that loads column `i` (-1: the rowid) of the current row into `target`. */
  load(i: number, target: number): void
  /** Expressions already computed, by exprKey: the aggregates of an aggregate query. */
  computed?: Map<string, number>
}

/** Columns of the row a table cursor is on. */
export function tableScope(b: ProgramBuilder, table: Table, cursor: number): Scope {
  return {
    table,
    load(i, target) {
      if (i === -1 || i === table.rowidAlias) {
        b.emit('Rowid', cursor, target)
        return
      }
      b.emit('Column', cursor, i, target, null, 0, `r[${target}]=${table.name}.${table.columns[i]!.name}`)
      // REAL columns may store integral values as integers; they read back as REAL.
      if (table.columns[i]!.affinity === 'E') b.emit('RealAffinity', target)
    },
  }
}

/** Columns copied into registers: `registers.get(i)` holds column i. */
export function registerScope(b: ProgramBuilder, table: Table, registers: Map<number, number>, computed?: Map<string, number>): Scope {
  return {
    table,
    computed,
    load(i, target) {
      b.emit('Copy', registers.get(i)!, target)
    },
  }
}

/** The position of a column in the table, -1 for the rowid. */
export function resolveColumn(table: Table | null, e: Extract<Expr, { kind: 'column' }>): number {
  const name = e.name.toLowerCase()
  if (table !== null && (e.table === undefined || e.table.toLowerCase() === table.name.toLowerCase())) {
    const i = table.columns.findIndex((column) => column.name.toLowerCase() === name)
    if (i !== -1) return i
    if (name === 'rowid' || name === 'oid' || name === '_rowid_') return -1
  }
  throw new Error(`no such column: ${e.table !== undefined ? e.table + '.' : ''}${e.name}`)
}

/** count(x), sum(x)...: an aggregate. (min and max with several arguments are scalar functions in the original.) */
export const isAggregate = (e: Expr): boolean =>
  e.kind === 'call' && e.name.toLowerCase() in aggregateFunctions && (e.star || e.args.length === 1)

/** A key that is equal for equal expressions: `count(*)` in SELECT and in HAVING are one aggregate. */
export function exprKey(e: Expr): string {
  return JSON.stringify(e, (_key, value: unknown) => (typeof value === 'bigint' ? `${value}n` : value instanceof Uint8Array ? [...value] : value))
}

function children(e: Expr): Expr[] {
  switch (e.kind) {
    case 'unary':
    case 'isnull':
      return [e.expr]
    case 'binary':
      return [e.left, e.right]
    case 'call':
      return e.args
    default:
      return []
  }
}

/** The aggregate calls in an expression (not nested in each other: that is an error). */
export function collectAggregates(e: Expr, out: Expr[]): void {
  if (e.kind === 'call' && isAggregate(e)) {
    for (const arg of e.args) {
      const inner: Expr[] = []
      collectAggregates(arg, inner)
      if (inner.length > 0) throw new Error(`misuse of aggregate function ${e.name}()`)
    }
    if (!out.some((other) => exprKey(other) === exprKey(e))) out.push(e)
    return
  }
  for (const child of children(e)) collectAggregates(child, out)
}

/** The table columns an expression reads. */
export function collectColumns(table: Table | null, e: Expr, out: Set<number>): void {
  if (e.kind === 'column') out.add(resolveColumn(table, e))
  for (const child of children(e)) collectColumns(table, child, out)
}

export function isConstant(e: Expr): boolean {
  return e.kind !== 'column' && !isAggregate(e) && children(e).every(isConstant)
}

/** A column's affinity; any other expression has none. */
export function exprAffinity(scope: Scope, e: Expr): Affinity {
  if (e.kind !== 'column') return 'A'
  const i = resolveColumn(scope.table, e)
  return i === -1 ? 'D' : scope.table!.columns[i]!.affinity
}

/** The name of a result column without an alias: the column's name, or the expression's text. */
export function exprName(e: Expr): string {
  switch (e.kind) {
    case 'column':
      return e.name
    case 'literal':
      return literalText(e.value)
    case 'param':
      return '?'
    case 'unary':
      return e.op === 'NOT' ? `NOT ${exprName(e.expr)}` : e.op + exprName(e.expr)
    case 'binary':
      return `${exprName(e.left)} ${e.op} ${exprName(e.right)}`
    case 'isnull':
      return `${exprName(e.expr)} IS ${e.not ? 'NOT ' : ''}NULL`
    case 'call':
      return `${e.name}(${e.star ? '*' : e.args.map(exprName).join(', ')})`
  }
}

function literalText(value: SqlValue): string {
  if (value === null) return 'NULL'
  if (typeof value === 'string') return `'${value.replaceAll("'", "''")}'`
  if (value instanceof Uint8Array) return `x'${Buffer.from(value).toString('hex')}'`
  return String(value)
}

const ARITHMETIC = { '+': 'Add', '-': 'Subtract', '*': 'Multiply', '/': 'Divide', '%': 'Remainder', '||': 'Concat' } as const
const COMPARISON = { '=': 'Eq', '!=': 'Ne', '<': 'Lt', '<=': 'Le', '>': 'Gt', '>=': 'Ge' } as const

export function compileLiteral(b: ProgramBuilder, value: SqlValue, target: number): void {
  if (value === null) b.emit('Null', 0, target)
  else if (typeof value === 'bigint') {
    if (value >= -(2n ** 31n) && value < 2n ** 31n) b.emit('Integer', Number(value), target)
    else b.emit('Int64', 0, target, 0, value)
  } else if (typeof value === 'number') b.emit('Real', 0, target, 0, value)
  else if (typeof value === 'string') b.emit('String8', 0, target, 0, value)
  else b.emit('Blob', value.length, target, 0, value)
}

/** Emits code that computes `e` into register `target`. */
export function compileExpr(b: ProgramBuilder, scope: Scope, e: Expr, target: number): void {
  const computed = scope.computed?.get(exprKey(e))
  if (computed !== undefined) {
    b.emit('Copy', computed, target)
    return
  }
  switch (e.kind) {
    case 'literal':
      compileLiteral(b, e.value, target)
      return
    case 'column':
      scope.load(resolveColumn(scope.table, e), target)
      return
    case 'param':
      b.emit('Variable', e.index, target)
      return
    case 'unary': {
      const inner = e.expr
      if (e.op === '-' && inner.kind === 'literal' && (typeof inner.value === 'bigint' || typeof inner.value === 'number')) {
        compileLiteral(b, -inner.value as SqlValue, target)
      } else if (e.op === '+') {
        compileExpr(b, scope, inner, target)
      } else if (e.op === '-') {
        const zero = b.register()
        b.emit('Integer', 0, zero)
        compileExpr(b, scope, inner, target)
        b.emit('Subtract', target, zero, target)
      } else {
        compileExpr(b, scope, inner, target)
        b.emit('Not', target, target)
      }
      return
    }
    case 'isnull': {
      const value = b.register()
      compileExpr(b, scope, e.expr, value)
      b.emit('Integer', 0, target)
      const jump = b.emit(e.not ? 'IsNull' : 'NotNull', value)
      b.emit('Integer', 1, target)
      b.jumpHere(jump)
      return
    }
    case 'binary': {
      const left = b.register()
      const right = b.register()
      if (e.op === 'LIKE') {
        // like(pattern, string): the pattern is the right operand.
        compileExpr(b, scope, e.right, left)
        compileExpr(b, scope, e.left, right)
        b.emit('Function', left, 2, target, 'like')
        return
      }
      compileExpr(b, scope, e.left, left)
      compileExpr(b, scope, e.right, right)
      if (e.op === 'AND' || e.op === 'OR') b.emit(e.op === 'AND' ? 'And' : 'Or', left, right, target)
      else if (e.op in COMPARISON) {
        const affinity = comparisonAffinity(exprAffinity(scope, e.left), exprAffinity(scope, e.right))
        b.emit(COMPARISON[e.op as keyof typeof COMPARISON], left, right, target, affinity)
      } else {
        // As in the original, P2 is the left operand: Subtract P1 P2 P3 is r[P3] = r[P2] - r[P1].
        b.emit(ARITHMETIC[e.op as keyof typeof ARITHMETIC], right, left, target)
      }
      return
    }
    case 'call': {
      const name = e.name.toLowerCase()
      if (isAggregate(e)) throw new Error(`misuse of aggregate function ${e.name}()`)
      if (!(name in scalarFunctions)) throw new Error(`no such function: ${e.name}`)
      const first = b.register(Math.max(1, e.args.length))
      e.args.forEach((arg, i) => compileExpr(b, scope, arg, first + i))
      b.emit('Function', first, e.args.length, target, name)
      return
    }
  }
}

/** Splits `a AND b AND c` into its terms. */
export function andTerms(e: Expr | null): Expr[] {
  if (e === null) return []
  if (e.kind === 'binary' && e.op === 'AND') return [...andTerms(e.left), ...andTerms(e.right)]
  return [e]
}
