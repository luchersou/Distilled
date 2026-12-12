/**
 * INSERT, UPDATE, DELETE (insert.c, update.c, delete.c).
 *
 * A row is written as: compute the column values, apply the column
 * affinities, check constraints, make the record, insert it into the table
 * b-tree; then, for every index, insert (indexed columns..., rowid).
 *
 * UPDATE and DELETE work in two passes: the WHERE loop collects the rowids
 * in a RowSet, then a second loop changes the rows one by one. Changing a
 * b-tree under a cursor that is walking it would make the walk skip or
 * repeat rows; the original also often works this way ("one-pass" is an
 * optimization for the cases it can prove safe).
 */
import type { Index, Table } from '../schema.ts'
import type { Expr, Statement } from '../sql/ast.ts'
import type { ProgramBuilder } from '../vdbe/program.ts'
import { compileExpr, registerScope, resolveColumn } from './expr.ts'
import { whereLoop } from './where.ts'

/** Opens a write cursor on the table and on each of its indexes. */
function openForWrite(b: ProgramBuilder, table: Table): { cursor: number; indexCursors: number[] } {
  const cursor = b.cursor()
  b.emit('OpenWrite', cursor, table.rootpage, table.columns.length, null, 0, table.name)
  const indexCursors = table.indexes.map((index) => {
    const c = b.cursor()
    b.emit('OpenWrite', c, index.rootpage, index.columns.length + 1, 'index', 0, index.name)
    return c
  })
  return { cursor, indexCursors }
}

const constraintName = (table: Table, columns: number[]) => columns.map((c) => `${table.name}.${table.columns[c]!.name}`).join(', ')

/** Index key registers (indexed columns, rowid) copied from the row's registers. */
function indexKey(b: ProgramBuilder, table: Table, index: Index, values: number, rowid: number): number {
  const first = b.register(index.columns.length + 1)
  index.columns.forEach((c, i) => b.emit('Copy', c === table.rowidAlias ? rowid : values + c, first + i))
  b.emit('Copy', rowid, first + index.columns.length)
  return first
}

/**
 * Checks constraints, writes the row at `rowid` and its index entries.
 * `values` holds every column, the rowid alias column included.
 */
function writeRow(b: ProgramBuilder, table: Table, open: { cursor: number; indexCursors: number[] }, values: number, rowid: number, flags: number): void {
  const n = table.columns.length
  b.emit('Affinity', values, n, 0, table.columns.map((c) => c.affinity).join(''))
  table.columns.forEach((column, i) => {
    if (column.notNull && i !== table.rowidAlias) {
      b.emit('HaltIfNull', 19, 0, values + i, `NOT NULL constraint failed: ${table.name}.${column.name}`)
    }
  })
  table.indexes.forEach((index, k) => {
    if (!index.unique) return
    const key = indexKey(b, table, index, values, rowid)
    const ok = b.emit('NoConflict', open.indexCursors[k]!, 0, key, index.columns.length)
    b.emit('Halt', 19, 0, 0, `UNIQUE constraint failed: ${constraintName(table, index.columns)}`)
    b.jumpHere(ok)
  })
  // The rowid alias is stored as NULL: its value is the key.
  if (table.rowidAlias !== -1) b.emit('Null', 0, values + table.rowidAlias)
  const record = b.register()
  b.emit('MakeRecord', values, n, record)
  b.emit('Insert', open.cursor, record, rowid, table.name, flags)
  table.indexes.forEach((index, k) => {
    const key = indexKey(b, table, index, values, rowid)
    const entry = b.register()
    b.emit('MakeRecord', key, index.columns.length + 1, entry)
    b.emit('IdxInsert', open.indexCursors[k]!, entry, key, index.name)
  })
}

/** If the row's rowid (from a rowid alias value) is taken: UNIQUE constraint failed. */
function checkRowidFree(b: ProgramBuilder, table: Table, cursor: number, rowid: number): void {
  const free = b.emit('NotExists', cursor, 0, rowid)
  b.emit('Halt', 19, 0, 0, `UNIQUE constraint failed: ${constraintName(table, [table.rowidAlias])}`)
  b.jumpHere(free)
}

export function compileInsert(b: ProgramBuilder, s: Extract<Statement, { kind: 'insert' }>, table: Table): void {
  const n = table.columns.length
  const targets = s.columns === null ? table.columns.map((_, i) => i) : s.columns.map((name) => resolveColumn(table, { kind: 'column', name }))
  if (targets.includes(-1)) throw new Error('this model cannot set the rowid of a table without an INTEGER PRIMARY KEY')
  const open = openForWrite(b, table)
  const noColumns = { table: null, load: () => {} }
  for (const row of s.rows) {
    if (row.length !== targets.length) {
      throw new Error(s.columns === null
        ? `table ${table.name} has ${n} columns but ${row.length} values were supplied`
        : `${row.length} values for ${targets.length} columns`)
    }
    const values = b.register(n)
    const rowid = b.register()
    table.columns.forEach((column, i) => {
      const k = targets.indexOf(i)
      if (k !== -1) compileExpr(b, noColumns, row[k]!, values + i)
      else if (column.default !== null) compileExpr(b, noColumns, column.default, values + i)
      else b.emit('Null', 0, values + i)
    })
    if (table.rowidAlias === -1) {
      b.emit('NewRowid', open.cursor, rowid)
    } else {
      // INTEGER PRIMARY KEY: NULL means "pick one" (the largest rowid + 1).
      const given = b.emit('NotNull', values + table.rowidAlias)
      b.emit('NewRowid', open.cursor, rowid)
      const done = b.emit('Goto')
      b.jumpHere(given)
      b.emit('Copy', values + table.rowidAlias, rowid)
      b.emit('MustBeInt', rowid)
      checkRowidFree(b, table, open.cursor, rowid)
      b.jumpHere(done)
    }
    writeRow(b, table, open, values, rowid, 3)
  }
}

/** First pass of UPDATE and DELETE: the rowids WHERE matches. Returns the RowSet register. */
function collectRowids(b: ProgramBuilder, table: Table, where: Expr | null): number {
  const rowSet = b.register()
  b.emit('Null', 0, rowSet)
  whereLoop(b, table, where, (loop) => {
    const rowid = b.register()
    loop.scope.load(-1, rowid)
    b.emit('RowSetAdd', rowSet, rowid)
  })
  return rowSet
}

/** Deletes the index entries of the row whose columns are in `values`. */
function deleteIndexEntries(b: ProgramBuilder, table: Table, indexCursors: number[], values: number, rowid: number): void {
  table.indexes.forEach((index, k) => {
    const key = indexKey(b, table, index, values, rowid)
    b.emit('IdxDelete', indexCursors[k]!, key, index.columns.length + 1, index.name)
  })
}

/** Second pass: for each collected rowid, the old row's columns into registers, then `body`. */
function eachRow(b: ProgramBuilder, table: Table, rowSet: number, body: (open: { cursor: number; indexCursors: number[] }, values: number, rowid: number) => void): void {
  const open = openForWrite(b, table)
  const rowid = b.register()
  const values = b.register(table.columns.length)
  const top = b.emit('RowSetRead', rowSet, 0, rowid)
  b.emit('NotExists', open.cursor, top, rowid)
  table.columns.forEach((column, i) => {
    if (i === table.rowidAlias) b.emit('Copy', rowid, values + i)
    else {
      b.emit('Column', open.cursor, i, values + i)
      if (column.affinity === 'E') b.emit('RealAffinity', values + i)
    }
  })
  body(open, values, rowid)
  b.emit('Goto', 0, top)
  b.jumpHere(top)
}

export function compileDelete(b: ProgramBuilder, s: Extract<Statement, { kind: 'delete' }>, table: Table): void {
  const rowSet = collectRowids(b, table, s.where)
  eachRow(b, table, rowSet, (open, values, rowid) => {
    deleteIndexEntries(b, table, open.indexCursors, values, rowid)
    b.emit('Delete', open.cursor, 0, rowid, table.name, 1)
  })
}

export function compileUpdate(b: ProgramBuilder, s: Extract<Statement, { kind: 'update' }>, table: Table): void {
  const sets = s.sets.map((set) => {
    const column = resolveColumn(table, { kind: 'column', name: set.column })
    if (column === -1) throw new Error('this model cannot set the rowid of a table without an INTEGER PRIMARY KEY')
    return { column, expr: set.expr }
  })
  const rowSet = collectRowids(b, table, s.where)
  eachRow(b, table, rowSet, (open, old, rowid) => {
    // New values, computed from the old row.
    const n = table.columns.length
    const values = b.register(n)
    const oldColumns = registerScope(b, table, new Map(table.columns.map((_, i) => [i, old + i])))
    for (let i = 0; i < n; i++) {
      const set = sets.findLast((x) => x.column === i)
      if (set !== undefined) compileExpr(b, oldColumns, set.expr, values + i)
      else b.emit('Copy', old + i, values + i)
    }
    deleteIndexEntries(b, table, open.indexCursors, old, rowid)
    let newRowid = rowid
    if (table.rowidAlias !== -1 && sets.some((x) => x.column === table.rowidAlias)) {
      // The key itself changes: the row moves.
      newRowid = b.register()
      b.emit('Copy', values + table.rowidAlias, newRowid)
      b.emit('MustBeInt', newRowid)
      const same = b.register()
      b.emit('Eq', rowid, newRowid, same)
      const skip = b.emit('If', same)
      b.emit('Delete', open.cursor, 0, rowid, table.name)
      checkRowidFree(b, table, open.cursor, newRowid)
      b.jumpHere(skip)
    }
    writeRow(b, table, open, values, newRowid, 1)
  })
}
