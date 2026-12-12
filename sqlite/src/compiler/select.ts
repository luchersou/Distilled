/**
 * SELECT to bytecode (select.c).
 *
 * A plain query is one WHERE loop that emits a ResultRow per row. Two
 * things add stages:
 *
 *   ORDER BY   rows go into a sorter as (sort keys, result columns),
 *              then a second loop reads them back in order
 *
 *   GROUP BY   rows go into a sorter as (group keys, columns used), sorted
 *              so each group is a run of equal keys; a second loop steps
 *              the aggregates and, where the key changes, calls the output
 *              subroutine (Gosub) for the finished group
 *
 *              Compare/Jump  key changed?  → Gosub output, reset accumulators
 *              AggStep ...   add this row to every aggregate
 *              output:       AggFinal, HAVING, the result row
 *
 *   An aggregate without GROUP BY is one group, output even when empty:
 *   SELECT count(*) FROM empty_table is one row, 0.
 */
import type { Table } from '../schema.ts'
import type { Expr, Select } from '../sql/ast.ts'
import type { ProgramBuilder } from '../vdbe/program.ts'
import {
  collectAggregates,
  collectColumns,
  compileExpr,
  exprKey,
  registerScope,
  type Scope,
} from './expr.ts'
import { whereLoop } from './where.ts'

interface Output {
  /** Emits one result row, given the scope its expressions read. */
  emit(scope: Scope, skips: number[]): void
}

/** A result column's alias used elsewhere (`SELECT count(*) AS n ... HAVING n > 1`) stands for its expression. */
function substituteAliases(e: Expr, select: Select, table: Table | null): Expr {
  if (e.kind === 'column' && e.table === undefined) {
    const isColumn = table?.columns.some((c) => c.name.toLowerCase() === e.name.toLowerCase()) ?? false
    const aliased = select.columns.find((c) => c.alias?.toLowerCase() === e.name.toLowerCase())
    if (!isColumn && aliased?.expr) return aliased.expr
    return e
  }
  switch (e.kind) {
    case 'unary':
    case 'isnull':
      return { ...e, expr: substituteAliases(e.expr, select, table) }
    case 'binary':
      return { ...e, left: substituteAliases(e.left, select, table), right: substituteAliases(e.right, select, table) }
    case 'call':
      return { ...e, args: e.args.map((arg) => substituteAliases(arg, select, table)) }
    default:
      return e
  }
}

export function compileSelect(b: ProgramBuilder, original: Select, table: Table | null): string[] {
  const select: Select = {
    ...original,
    where: original.where && substituteAliases(original.where, original, table),
    having: original.having && substituteAliases(original.having, original, table),
    groupBy: original.groupBy.map((e) => substituteAliases(e, original, table)),
  }
  // Expand `*`.
  const columns: Array<{ expr: Expr; name: string }> = []
  for (const column of select.columns) {
    if (column.expr === null) {
      if (table === null) throw new Error('no tables specified')
      for (const c of table.columns) columns.push({ expr: { kind: 'column', name: c.name }, name: c.name })
    } else {
      columns.push({ expr: column.expr, name: column.alias ?? (column.expr.kind === 'column' ? column.expr.name : column.text) })
    }
  }

  // ORDER BY 2 and ORDER BY alias mean result columns.
  const orderBy = select.orderBy.map((term) => {
    const e = term.expr
    if (e.kind === 'literal' && typeof e.value === 'bigint') {
      const column = columns[Number(e.value) - 1]
      if (column === undefined) throw new Error(`ORDER BY term out of range - should be between 1 and ${columns.length}`)
      return { expr: column.expr, desc: term.desc }
    }
    return { expr: substituteAliases(e, select, table), desc: term.desc }
  })

  // LIMIT and OFFSET: counters checked as rows come out.
  let limit = 0
  let offset = 0
  const limitBreaks: number[] = []
  if (select.limit !== null) {
    limit = b.register()
    compileExpr(b, { table: null, load: () => {} }, select.limit, limit)
    b.emit('MustBeInt', limit)
    limitBreaks.push(b.emit('IfNot', limit, 0, 1)) // LIMIT 0: nothing
    if (select.offset !== null) {
      offset = b.register()
      compileExpr(b, { table: null, load: () => {} }, select.offset, offset)
      b.emit('MustBeInt', offset)
    }
  }
  const resultRow = (first: number, skips: number[]) => {
    if (offset !== 0) skips.push(b.emit('IfPos', offset, 0, 1))
    b.emit('ResultRow', first, columns.length)
    if (limit !== 0) limitBreaks.push(b.emit('DecrJumpZero', limit))
  }

  // The output: straight to ResultRow, or into the ORDER BY sorter.
  let output: Output
  let sorter = -1
  if (orderBy.length === 0) {
    output = {
      emit(scope, skips) {
        const first = b.register(columns.length)
        columns.forEach((c, i) => compileExpr(b, scope, c.expr, first + i))
        resultRow(first, skips)
      },
    }
  } else {
    sorter = b.cursor()
    b.emit('SorterOpen', sorter, orderBy.length, 0, orderBy.map((t) => t.desc))
    output = {
      emit(scope) {
        const first = b.register(orderBy.length + columns.length)
        orderBy.forEach((t, i) => compileExpr(b, scope, t.expr, first + i))
        columns.forEach((c, i) => compileExpr(b, scope, c.expr, first + orderBy.length + i))
        const record = b.register()
        b.emit('MakeRecord', first, orderBy.length + columns.length, record)
        b.emit('SorterInsert', sorter, record)
      },
    }
  }

  const aggregates: Expr[] = []
  for (const e of [...columns.map((c) => c.expr), ...(select.having ? [select.having] : []), ...orderBy.map((t) => t.expr)]) {
    collectAggregates(e, aggregates)
  }
  if (select.where !== null) {
    const inWhere: Expr[] = []
    collectAggregates(select.where, inWhere)
    if (inWhere.length > 0) throw new Error('misuse of aggregate function in WHERE')
  }
  const isAggregateQuery = aggregates.length > 0 || select.groupBy.length > 0
  if (!isAggregateQuery && select.having !== null) throw new Error('HAVING clause on a non-aggregate query')

  if (!isAggregateQuery) {
    if (table === null) {
      if (select.where !== null) {
        const test = b.register()
        compileExpr(b, { table: null, load: () => {} }, select.where, test)
        const skip = b.emit('IfNot', test, 0, 1)
        output.emit({ table: null, load: () => {} }, [])
        b.jumpHere(skip)
      } else {
        const skips: number[] = []
        output.emit({ table: null, load: () => {} }, skips)
        for (const addr of skips) b.jumpHere(addr)
      }
    } else {
      whereLoop(b, table, select.where, (loop) => {
        const skips: number[] = []
        output.emit(loop.scope, skips)
        loop.skips.push(...skips)
        loop.breaks.push(...limitBreaks.splice(0))
      })
    }
  } else {
    if (table === null) throw new Error('aggregate queries need a FROM clause in this model')
    compileAggregate(b, select, table, columns.map((c) => c.expr), orderBy.map((t) => t.expr), aggregates, output)
  }

  if (sorter !== -1) {
    // Second pass: read the sorted rows back.
    b.plan.push('USE TEMP B-TREE FOR ORDER BY')
    const first = b.register(columns.length)
    const sort = b.emit('SorterSort', sorter)
    const top = b.here
    const skips: number[] = []
    columns.forEach((_, i) => b.emit('Column', sorter, orderBy.length + i, first + i))
    resultRow(first, skips)
    for (const addr of skips) b.jumpHere(addr)
    b.emit('SorterNext', sorter, top)
    b.jumpHere(sort)
  }
  for (const addr of limitBreaks) b.jumpHere(addr)
  return columns.map((c) => c.name)
}

function compileAggregate(
  b: ProgramBuilder,
  select: Select,
  table: Table,
  results: Expr[],
  orderBy: Expr[],
  aggregates: Expr[],
  output: Output,
): void {
  // Every column the query reads: each row copies them into registers, so
  // the output, which runs after the group's last row, can still read them.
  const used = new Set<number>()
  for (const e of [...results, ...orderBy, ...select.groupBy, ...(select.having ? [select.having] : [])]) collectColumns(table, e, used)
  const columns = [...used]
  const columnRegisters = new Map(columns.map((c) => [c, b.register()]))
  const accumulators = new Map(aggregates.map((a) => [exprKey(a), b.register()]))
  const resetAccumulators = () => {
    if (aggregates.length > 0) b.emit('Null', 0, accumulators.get(exprKey(aggregates[0]!))!, accumulators.get(exprKey(aggregates.at(-1)!))!)
    b.emit('Integer', 0, hasRow)
  }
  const rowScope = registerScope(b, table, columnRegisters)
  const outputScope = registerScope(b, table, columnRegisters, accumulators)
  const hasRow = b.register()
  const outputReturn = b.register()
  resetAccumulators()

  /** Adds the current row (its columns already copied) to each aggregate. */
  const step = () => {
    for (const a of aggregates) {
      if (a.kind !== 'call') continue
      const first = b.register(Math.max(1, a.args.length))
      a.args.forEach((arg, i) => compileExpr(b, rowScope, arg, first + i))
      b.emit('AggStep', first, a.args.length, accumulators.get(exprKey(a))!, a.name.toLowerCase())
    }
    b.emit('Integer', 1, hasRow)
  }

  const groupCount = select.groupBy.length
  const outputSubroutine: number[] = []
  if (groupCount === 0) {
    whereLoop(b, table, select.where, (loop) => {
      for (const c of columns) loop.scope.load(c, columnRegisters.get(c)!)
      step()
    })
    outputSubroutine.push(b.emit('Gosub', outputReturn))
  } else {
    // First pass: (group keys, used columns) into a sorter.
    const sorter = b.cursor()
    b.emit('SorterOpen', sorter, groupCount, 0, select.groupBy.map(() => false))
    whereLoop(b, table, select.where, (loop) => {
      const first = b.register(groupCount + columns.length)
      select.groupBy.forEach((e, i) => compileExpr(b, loop.scope, e, first + i))
      columns.forEach((c, i) => loop.scope.load(c, first + groupCount + i))
      const record = b.register()
      b.emit('MakeRecord', first, groupCount + columns.length, record)
      b.emit('SorterInsert', sorter, record)
    })
    b.plan.push('USE TEMP B-TREE FOR GROUP BY')
    // Second pass: groups are runs of equal keys.
    const previous = b.register(groupCount)
    const current = b.register(groupCount)
    b.emit('Null', 0, previous, previous + groupCount - 1)
    const sort = b.emit('SorterSort', sorter)
    const top = b.here
    for (let i = 0; i < groupCount; i++) b.emit('Column', sorter, i, current + i)
    b.emit('Compare', previous, current, groupCount)
    const jump = b.emit('Jump')
    b.setOperand(jump, 'p1')
    b.setOperand(jump, 'p3')
    b.emit('Copy', current, previous, groupCount - 1)
    outputSubroutine.push(b.emit('Gosub', outputReturn))
    resetAccumulators()
    b.setOperand(jump, 'p2')
    columns.forEach((c, i) => b.emit('Column', sorter, groupCount + i, columnRegisters.get(c)!))
    step()
    b.emit('SorterNext', sorter, top)
    outputSubroutine.push(b.emit('Gosub', outputReturn))
    b.jumpHere(sort)
  }
  const done = b.emit('Goto')

  // The output subroutine. A GROUP BY group exists only if it had a row.
  for (const addr of outputSubroutine) b.ops[addr]!.p2 = b.here
  const skips: number[] = []
  if (groupCount > 0) skips.push(b.emit('IfNot', hasRow, 0, 1))
  for (const a of aggregates) b.emit('AggFinal', accumulators.get(exprKey(a))!, 0, 0, (a as { name: string }).name.toLowerCase())
  if (select.having !== null) {
    const test = b.register()
    compileExpr(b, outputScope, select.having, test)
    skips.push(b.emit('IfNot', test, 0, 1))
  }
  output.emit(outputScope, skips)
  for (const addr of skips) b.jumpHere(addr)
  b.emit('Return', outputReturn)
  b.jumpHere(done)
}
