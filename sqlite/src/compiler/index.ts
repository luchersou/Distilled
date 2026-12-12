/**
 * The compiler: a parsed statement to a VDBE program (the original
 * spreads it over build.c, select.c, insert.c, where.c, expr.c...).
 *
 * Every program has the same frame, as in the original:
 *
 *   0    Init         jump to the setup at the end
 *   1    ...          the statement
 *   n    Halt
 *   n+1  Transaction  start a read or write transaction, check the schema cookie
 *   n+2  Goto 1
 *
 * The schema cookie is the one the statement was compiled against: if
 * another statement changed the schema since, Transaction fails and the
 * statement is compiled again.
 */
import { Schema, type Table } from '../schema.ts'
import type { Statement } from '../sql/ast.ts'
import { ProgramBuilder, type Program } from '../vdbe/program.ts'
import { compileSelect } from './select.ts'
import { compileDelete, compileInsert, compileUpdate } from './write.ts'

export function compile(statement: Statement, schema: Schema): Program {
  const b = new ProgramBuilder()
  const init = b.emit('Init')
  let columnNames: string[] = []
  let writes = true
  switch (statement.kind) {
    case 'select':
      writes = false
      columnNames = compileSelect(b, statement, statement.from === null ? null : schema.table(statement.from))
      break
    case 'insert':
      compileInsert(b, statement, writable(schema, statement.table))
      break
    case 'update':
      compileUpdate(b, statement, writable(schema, statement.table))
      break
    case 'delete':
      compileDelete(b, statement, writable(schema, statement.table))
      break
    case 'createTable':
    case 'createIndex':
      if (!compileCreate(b, statement, schema)) writes = false
      break
    case 'drop':
      if (!compileDrop(b, statement, schema)) writes = false
      break
    case 'begin':
    case 'commit':
    case 'rollback':
      // AutoCommit P1 P2: P1 = 1 back to autocommit (COMMIT/ROLLBACK), P2 = 1 roll back.
      b.emit('AutoCommit', statement.kind === 'begin' ? 0 : 1, statement.kind === 'rollback' ? 1 : 0)
      b.emit('Halt')
      b.jumpHere(init)
      b.emit('Goto', 0, 1)
      return { ops: b.ops, columnNames, writes: false, plan: b.plan }
  }
  b.emit('Halt')
  b.jumpHere(init)
  b.emit('Transaction', 0, writes ? 1 : 0, schema.cookie, null, 0, `usesStmtJournal=${writes ? 1 : 0}`)
  b.emit('Goto', 0, 1)
  return { ops: b.ops, columnNames, writes, plan: b.plan }
}

function writable(schema: Schema, name: string): Table {
  const table = schema.table(name)
  if (table.rootpage === 1) throw new Error(`table ${table.name} may not be modified`)
  return table
}

/** The sqlite_schema row, then bump the cookie and reload the schema. */
function addSchemaRow(b: ProgramBuilder, type: string, name: string, table: string, root: number, sql: string, schema: Schema): void {
  const cursor = b.cursor()
  b.emit('OpenWrite', cursor, 1, 5, null, 0, 'sqlite_schema')
  const first = b.register(5)
  b.emit('String8', 0, first, 0, type)
  b.emit('String8', 0, first + 1, 0, name)
  b.emit('String8', 0, first + 2, 0, table)
  b.emit('Copy', root, first + 3)
  b.emit('String8', 0, first + 4, 0, sql)
  const record = b.register()
  b.emit('MakeRecord', first, 5, record)
  const rowid = b.register()
  b.emit('NewRowid', cursor, rowid)
  b.emit('Insert', cursor, record, rowid, 'sqlite_schema')
  b.emit('SetCookie', 0, 1, schema.cookie + 1)
  b.emit('ParseSchema', 0, 0, 0, `name='${name}'`)
}

/** Returns false when IF NOT EXISTS makes it a no-op. */
function compileCreate(b: ProgramBuilder, s: Extract<Statement, { kind: 'createTable' | 'createIndex' }>, schema: Schema): boolean {
  const lower = s.name.toLowerCase()
  if (schema.tables.has(lower) || schema.indexes.has(lower) || lower.startsWith('sqlite_')) {
    if (s.ifNotExists && !lower.startsWith('sqlite_')) return false
    throw new Error(`${schema.indexes.has(lower) ? 'index' : 'table'} ${s.name} already exists`)
  }
  const root = b.register()
  if (s.kind === 'createTable') {
    new Schema().addTable(s.sql, 0) // validates the definition now, not when the schema is reloaded
    b.emit('CreateBtree', 0, root, 1)
    addSchemaRow(b, 'table', s.name, s.name, root, s.sql, schema)
    return true
  }

  // CREATE INDEX: an empty index b-tree, then one entry per existing row.
  const table = writable(schema, s.table)
  const scratch = new Schema()
  scratch.tables.set(table.name.toLowerCase(), { ...table, indexes: [] })
  const index = scratch.addIndex(s.sql, 0)
  b.emit('CreateBtree', 0, root, 2)
  // Rows go through a sorter first: inserting into the index while a cursor walks the table is not allowed.
  const sorter = b.cursor()
  const n = index.columns.length
  b.emit('SorterOpen', sorter, n + 1, 0, new Array(n + 1).fill(false))
  const tableCursor = b.cursor()
  b.emit('OpenRead', tableCursor, table.rootpage, table.columns.length, null, 0, table.name)
  const empty = b.emit('Rewind', tableCursor)
  const top = b.here
  const key = b.register(n + 1)
  index.columns.forEach((c, i) => {
    if (c === table.rowidAlias) b.emit('Rowid', tableCursor, key + i)
    else b.emit('Column', tableCursor, c, key + i)
  })
  b.emit('Rowid', tableCursor, key + n)
  const record = b.register()
  b.emit('MakeRecord', key, n + 1, record)
  b.emit('SorterInsert', sorter, record)
  b.emit('Next', tableCursor, top)
  b.jumpHere(empty)

  const indexCursor = b.cursor()
  b.emit('OpenWrite', indexCursor, root, n + 1, 'index', 2, s.name) // P5 = 2: the root page is in register P2
  const done = b.emit('SorterSort', sorter)
  const loop = b.here
  for (let i = 0; i <= n; i++) b.emit('Column', sorter, i, key + i)
  if (index.unique) {
    const ok = b.emit('NoConflict', indexCursor, 0, key, n)
    const names = index.columns.map((c) => `${table.name}.${table.columns[c]!.name}`).join(', ')
    b.emit('Halt', 19, 0, 0, `UNIQUE constraint failed: ${names}`)
    b.jumpHere(ok)
  }
  b.emit('MakeRecord', key, n + 1, record)
  b.emit('IdxInsert', indexCursor, record, key, s.name)
  b.emit('SorterNext', sorter, loop)
  b.jumpHere(done)
  addSchemaRow(b, 'index', s.name, table.name, root, s.sql, schema)
  return true
}

/** DROP: free the b-trees, delete the sqlite_schema rows. Returns false when IF EXISTS makes it a no-op. */
function compileDrop(b: ProgramBuilder, s: Extract<Statement, { kind: 'drop' }>, schema: Schema): boolean {
  const lower = s.name.toLowerCase()
  const found = s.what === 'table' ? schema.tables.get(lower) : schema.indexes.get(lower)
  if (found === undefined) {
    if (s.ifExists) return false
    throw new Error(`no such ${s.what}: ${s.name}`)
  }
  const roots = s.what === 'table' ? [(found as Table).rootpage, ...(found as Table).indexes.map((i) => i.rootpage)] : [found.rootpage]
  // sqlite_schema rows to delete: all rows of the table (tbl_name, column 2) or the index's row (name, column 1).
  const cursor = b.cursor()
  b.emit('OpenWrite', cursor, 1, 5, null, 0, 'sqlite_schema')
  const rowSet = b.register()
  const name = b.register()
  const value = b.register()
  const match = b.register()
  const rowid = b.register()
  b.emit('Null', 0, rowSet)
  b.emit('String8', 0, name, 0, found.name)
  const empty = b.emit('Rewind', cursor)
  const top = b.here
  b.emit('Column', cursor, s.what === 'table' ? 2 : 1, value)
  b.emit('Eq', value, name, match)
  const skip = b.emit('IfNot', match, 0, 1)
  b.emit('Rowid', cursor, rowid)
  b.emit('RowSetAdd', rowSet, rowid)
  b.jumpHere(skip)
  b.emit('Next', cursor, top)
  b.jumpHere(empty)
  const del = b.emit('RowSetRead', rowSet, 0, rowid)
  b.emit('Delete', cursor, 0, rowid, 'sqlite_schema')
  b.emit('Goto', 0, del)
  b.jumpHere(del)
  for (const root of roots) b.emit('Destroy', root)
  b.emit('SetCookie', 0, 1, schema.cookie + 1)
  b.emit('ParseSchema')
  return true
}
