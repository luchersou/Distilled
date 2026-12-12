/** The parse tree (parse.y builds the same shapes as C structs: Expr, Select, ...). */
import type { SqlValue } from '../record.ts'

export type Expr =
  | { kind: 'literal'; value: SqlValue }
  | { kind: 'column'; name: string; table?: string }
  | { kind: 'param'; index: number }
  | { kind: 'unary'; op: '-' | '+' | 'NOT'; expr: Expr }
  | { kind: 'binary'; op: BinaryOp; left: Expr; right: Expr }
  | { kind: 'isnull'; expr: Expr; not: boolean }
  | { kind: 'call'; name: string; args: Expr[]; star: boolean }

export type BinaryOp =
  | 'OR' | 'AND'
  | '=' | '!=' | '<' | '<=' | '>' | '>='
  | '+' | '-' | '*' | '/' | '%' | '||'
  | 'LIKE'

export interface ColumnDef {
  name: string
  type: string
  primaryKey: boolean
  notNull: boolean
  default: Expr | null
}

export interface ResultColumn {
  expr: Expr | null // null: `*`
  alias: string | null
  /** The expression as written: the column's name when it has no alias. */
  text: string
}

export interface OrderTerm {
  expr: Expr
  desc: boolean
}

export interface Select {
  kind: 'select'
  columns: ResultColumn[]
  from: string | null
  where: Expr | null
  groupBy: Expr[]
  having: Expr | null
  orderBy: OrderTerm[]
  limit: Expr | null
  offset: Expr | null
}

export type Statement =
  | Select
  | { kind: 'createTable'; name: string; columns: ColumnDef[]; ifNotExists: boolean; sql: string }
  | { kind: 'createIndex'; name: string; table: string; columns: string[]; unique: boolean; ifNotExists: boolean; sql: string }
  | { kind: 'drop'; what: 'table' | 'index'; name: string; ifExists: boolean }
  | { kind: 'insert'; table: string; columns: string[] | null; rows: Expr[][] }
  | { kind: 'update'; table: string; sets: Array<{ column: string; expr: Expr }>; where: Expr | null }
  | { kind: 'delete'; table: string; where: Expr | null }
  | { kind: 'begin' }
  | { kind: 'commit' }
  | { kind: 'rollback' }

export interface Explained {
  statement: Statement
  /** EXPLAIN: the bytecode; EXPLAIN QUERY PLAN: the plan. */
  explain: 'none' | 'bytecode' | 'plan'
  /** Number of `?` parameters. */
  paramCount: number
}
