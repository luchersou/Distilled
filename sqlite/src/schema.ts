/**
 * The schema lives in the database, as a table.
 *
 *   sqlite_schema (root page 1)
 *   type    name      tbl_name  rootpage  sql
 *   table   users     users     2         CREATE TABLE users(id INTEGER PRIMARY KEY, name TEXT)
 *   index   by_name   users     3         CREATE INDEX by_name ON users(name)
 *
 * SQLite stores the original CREATE text and parses it again whenever it
 * loads the schema (build.c, prepare.c). Creating a table is: allocate a
 * root page, insert a row here, bump the schema cookie in the header so
 * every connection knows its parsed copy is stale.
 */
import { Cursor, type Btree } from './btree.ts'
import { decodeRecord, type SqlValue } from './record.ts'
import type { Expr } from './sql/ast.ts'
import { parse } from './sql/parser.ts'
import { affinityOf, type Affinity } from './vdbe/values.ts'

export interface Column {
  name: string
  type: string
  affinity: Affinity
  notNull: boolean
  default: Expr | null
}

export interface Index {
  name: string
  table: string
  rootpage: number
  /** Positions of the indexed columns in the table. */
  columns: number[]
  unique: boolean
}

export interface Table {
  name: string
  rootpage: number
  columns: Column[]
  /**
   * The INTEGER PRIMARY KEY column, or -1. It is not stored in the record
   * (NULL takes its place): it IS the rowid, the b-tree's key.
   */
  rowidAlias: number
  indexes: Index[]
}

export const SCHEMA_TABLE: Table = {
  name: 'sqlite_schema',
  rootpage: 1,
  rowidAlias: -1,
  indexes: [],
  columns: ['type', 'name', 'tbl_name', 'rootpage', 'sql'].map((name) => ({
    name,
    type: name === 'rootpage' ? 'INT' : 'TEXT',
    affinity: name === 'rootpage' ? 'D' : 'B',
    notNull: false,
    default: null,
  })),
}

export class Schema {
  readonly tables = new Map<string, Table>()
  readonly indexes = new Map<string, Index>()
  cookie = 0

  table(name: string): Table {
    const lower = name.toLowerCase()
    if (lower === 'sqlite_schema' || lower === 'sqlite_master') return SCHEMA_TABLE
    const table = this.tables.get(lower)
    if (table === undefined) throw new Error(`no such table: ${name}`)
    return table
  }

  /** Reads every row of sqlite_schema and parses its CREATE statement. */
  static load(btree: Btree): Schema {
    const schema = new Schema()
    if (btree.pager.dbSize === 0) return schema
    schema.cookie = btree.getSchemaCookie()
    const rows: SqlValue[][] = []
    const cursor = new Cursor(btree, 1)
    for (let ok = cursor.first(); ok; ok = cursor.next()) rows.push(decodeRecord(cursor.record()))
    for (const [type, name, , rootpage, sql] of rows) {
      if (type === 'table') schema.addTable(sql as string, Number(rootpage))
    }
    for (const [type, name, , rootpage, sql] of rows) {
      if (type !== 'index') continue
      if (sql === null) throw new Error(`index ${name}: automatic indexes (UNIQUE or PRIMARY KEY constraints) are not supported by this model`)
      schema.addIndex(sql as string, Number(rootpage))
    }
    return schema
  }

  addTable(sql: string, rootpage: number): Table {
    const statement = parse(sql)[0]!.statement
    if (statement.kind !== 'createTable') throw new Error(`malformed schema: ${sql}`)
    let rowidAlias = -1
    const columns = statement.columns.map((def, i) => {
      if (def.primaryKey) {
        if (def.type.toUpperCase() !== 'INTEGER') {
          throw new Error('only INTEGER PRIMARY KEY is supported by this model (other keys need an automatic index)')
        }
        rowidAlias = i
      }
      return { name: def.name, type: def.type, affinity: affinityOf(def.type), notNull: def.notNull, default: def.default }
    })
    const table: Table = { name: statement.name, rootpage, columns, rowidAlias, indexes: [] }
    this.tables.set(statement.name.toLowerCase(), table)
    return table
  }

  addIndex(sql: string, rootpage: number): Index {
    const statement = parse(sql)[0]!.statement
    if (statement.kind !== 'createIndex') throw new Error(`malformed schema: ${sql}`)
    const table = this.table(statement.table)
    const columns = statement.columns.map((name) => {
      const i = table.columns.findIndex((column) => column.name.toLowerCase() === name.toLowerCase())
      if (i === -1) throw new Error(`no such column: ${name}`)
      return i
    })
    const index: Index = { name: statement.name, table: table.name, rootpage, columns, unique: statement.unique }
    table.indexes.push(index)
    this.indexes.set(statement.name.toLowerCase(), index)
    return index
  }
}
