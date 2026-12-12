/**
 * The WHERE loop (where.c): visit the rows a WHERE clause can match, by
 * the cheapest of three paths.
 *
 *   WHERE id = 7              SEARCH t USING INTEGER PRIMARY KEY (rowid=?)
 *                             one b-tree descent by rowid
 *   WHERE a = 1 AND b > 2     SEARCH t USING INDEX t_ab (a=? AND b>?)
 *                             seek the index to (1, 2), walk while a = 1,
 *                             fetch each row by the rowid at the end of the entry
 *   anything else             SCAN t
 *                             every row
 *
 * The planner looks only at terms `column op constant` joined by AND. The
 * original weighs costs with statistics and can drop terms the index
 * already guarantees; here the whole WHERE is still tested on each row, so
 * the index only narrows the visit.
 */
import type { Index, Table } from '../schema.ts'
import type { Expr } from '../sql/ast.ts'
import type { ProgramBuilder } from '../vdbe/program.ts'
import { andTerms, compileExpr, isConstant, resolveColumn, tableScope, type Scope } from './expr.ts'

type Comparison = '=' | '<' | '<=' | '>' | '>='

interface Term {
  column: number
  op: Comparison
  value: Expr
}

type Plan =
  | { kind: 'scan' }
  | { kind: 'rowid'; value: Expr }
  | { kind: 'index'; index: Index; eq: Expr[]; lower: Term | null; upper: Term | null }

const FLIP = { '=': '=', '<': '>', '<=': '>=', '>': '<', '>=': '<=' } as const

/** `column op constant` terms, column on the left. */
function usableTerms(table: Table, where: Expr | null): Term[] {
  const terms: Term[] = []
  for (const e of andTerms(where)) {
    if (e.kind !== 'binary' || !(e.op in FLIP)) continue
    const op = e.op as Comparison
    if (e.left.kind === 'column' && isConstant(e.right)) terms.push({ column: resolveColumn(table, e.left), op, value: e.right })
    else if (e.right.kind === 'column' && isConstant(e.left)) terms.push({ column: resolveColumn(table, e.right), op: FLIP[op], value: e.left })
  }
  return terms
}

export function choosePlan(table: Table, where: Expr | null): Plan {
  const terms = usableTerms(table, where)
  const rowidTerm = terms.find((t) => t.op === '=' && (t.column === -1 || t.column === table.rowidAlias))
  if (rowidTerm !== undefined) return { kind: 'rowid', value: rowidTerm.value }

  let best: Extract<Plan, { kind: 'index' }> | null = null
  for (const index of table.indexes) {
    const eq: Expr[] = []
    for (const column of index.columns) {
      const term = terms.find((t) => t.column === column && t.op === '=')
      if (term === undefined) break
      eq.push(term.value)
    }
    const next = index.columns[eq.length]
    const lower = terms.find((t) => t.column === next && (t.op === '>' || t.op === '>=')) ?? null
    const upper = terms.find((t) => t.column === next && (t.op === '<' || t.op === '<=')) ?? null
    const score = eq.length * 2 + (lower !== null || upper !== null ? 1 : 0)
    const bestScore = best === null ? 0 : best.eq.length * 2 + (best.lower !== null || best.upper !== null ? 1 : 0)
    if (score > bestScore) best = { kind: 'index', index, eq, lower, upper }
  }
  return best ?? { kind: 'scan' }
}

/** The plan as EXPLAIN QUERY PLAN prints it. */
export function describePlan(table: Table, plan: Plan): string {
  if (plan.kind === 'scan') return `SCAN ${table.name}`
  if (plan.kind === 'rowid') return `SEARCH ${table.name} USING INTEGER PRIMARY KEY (rowid=?)`
  const name = (i: number) => table.columns[plan.index.columns[i]!]!.name
  const parts = plan.eq.map((_, i) => `${name(i)}=?`)
  if (plan.lower !== null) parts.push(`${name(plan.eq.length)}>?`)
  if (plan.upper !== null) parts.push(`${name(plan.eq.length)}<?`)
  return `SEARCH ${table.name} USING INDEX ${plan.index.name} (${parts.join(' AND ')})`
}

export interface Loop {
  scope: Scope
  /** Jumps to patch to the end of this iteration (the row is skipped). */
  skips: number[]
  /** Jumps to patch to after the loop. */
  breaks: number[]
}

/**
 * Emits the loop: opens the cursors, positions them, tests WHERE, calls
 * `body` for each matching row. Records the plan line for EXPLAIN QUERY PLAN.
 */
export function whereLoop(
  b: ProgramBuilder,
  table: Table,
  where: Expr | null,
  body: (loop: Loop) => void,
): void {
  const plan = choosePlan(table, where)
  b.plan.push(describePlan(table, plan))
  const cursor = b.cursor()
  const scope = tableScope(b, table, cursor)
  const loop: Loop = { scope, skips: [], breaks: [] }
  b.emit('OpenRead', cursor, table.rootpage, table.columns.length, null, 0, table.name)

  const testWhereAndRunBody = () => {
    if (where !== null) {
      const test = b.register()
      compileExpr(b, scope, where, test)
      loop.skips.push(b.emit('IfNot', test, 0, 1)) // false or NULL: skip
    }
    body(loop)
  }

  if (plan.kind === 'rowid') {
    const rowid = b.register()
    compileExpr(b, scope, plan.value, rowid)
    loop.breaks.push(b.emit('SeekRowid', cursor, 0, rowid))
    testWhereAndRunBody()
    const end = b.here
    for (const addr of [...loop.skips, ...loop.breaks]) b.ops[addr]!.p2 = end
    return
  }

  if (plan.kind === 'scan') {
    loop.breaks.push(b.emit('Rewind', cursor))
    const top = b.here
    testWhereAndRunBody()
    for (const addr of loop.skips) b.ops[addr]!.p2 = b.here
    b.emit('Next', cursor, top)
  } else {
    const { index, eq, lower, upper } = plan
    const indexCursor = b.cursor()
    b.emit('OpenRead', indexCursor, index.rootpage, index.columns.length + 1, 'index', 0, index.name)
    // Keys take the column's affinity, as the index stores it: `a = '5'` on an INTEGER column seeks 5.
    const affinity = index.columns.map((c) => table.columns[c]!.affinity).join('')
    const keyOf = (bound: Term | null): [number, number] => {
      const values = bound === null ? eq : [...eq, bound.value]
      const first = b.register(Math.max(1, values.length))
      values.forEach((value, i) => compileExpr(b, scope, value, first + i))
      if (values.length > 0) b.emit('Affinity', first, values.length, 0, affinity.slice(0, values.length))
      return [first, values.length]
    }
    const [lowFirst, lowCount] = keyOf(lower)
    if (lowCount === 0) loop.breaks.push(b.emit('Rewind', indexCursor))
    else loop.breaks.push(b.emit(lower?.op === '>' ? 'SeekGT' : 'SeekGE', indexCursor, 0, lowFirst, lowCount))
    const [highFirst, highCount] = keyOf(upper)
    const top = b.here
    if (highCount > 0) loop.breaks.push(b.emit(upper?.op === '<' ? 'IdxGE' : 'IdxGT', indexCursor, 0, highFirst, highCount))
    const rowid = b.register()
    b.emit('IdxRowid', indexCursor, rowid)
    loop.skips.push(b.emit('SeekRowid', cursor, 0, rowid))
    testWhereAndRunBody()
    for (const addr of loop.skips) b.ops[addr]!.p2 = b.here
    b.emit('Next', indexCursor, top)
  }
  for (const addr of loop.breaks) b.ops[addr]!.p2 = b.here
}
