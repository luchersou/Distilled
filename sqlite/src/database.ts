/**
 * The connection: the public API (main.c, prepare.c, vdbeapi.c).
 *
 *   const db = Database.open('app.db')
 *   db.exec('CREATE TABLE users(id INTEGER PRIMARY KEY, name TEXT)')
 *   db.prepare('INSERT INTO users(name) VALUES (?)').run('ada')
 *   db.prepare('SELECT * FROM users').all()    // [{ id: 1, name: 'ada' }]
 *
 * prepare = tokenize, parse, compile to a VDBE program. Running it steps
 * the program until it halts.
 *
 * Transactions: outside BEGIN, each statement is its own transaction
 * (autocommit): it commits when the program halts, or rolls back if it
 * fails. Inside BEGIN...COMMIT, a failing statement undoes only its own
 * changes (the statement savepoint) and the transaction goes on.
 */
import { Btree } from './btree.ts'
import { compile } from './compiler/index.ts'
import { NodeVfs, type Vfs } from './os/vfs.ts'
import { Pager } from './pager.ts'
import type { SqlValue } from './record.ts'
import { Schema } from './schema.ts'
import type { Explained } from './sql/ast.ts'
import { parse } from './sql/parser.ts'
import { formatP4, type Program } from './vdbe/program.ts'
import { SchemaChangedError, Vdbe, type VdbeContext } from './vdbe/vdbe.ts'

/** Values as JavaScript sees them: integers are numbers when they fit exactly, bigints otherwise. */
export type Value = null | number | bigint | string | Uint8Array
export type Row = Record<string, Value>

export interface RunResult {
  changes: number
  lastInsertRowid: number | bigint
}

export class Database {
  readonly pager: Pager
  readonly btree: Btree
  schema: Schema
  private autocommit = true

  private constructor(vfs: Vfs, filename: string) {
    this.pager = new Pager(vfs, filename)
    this.btree = new Btree(this.pager)
    this.context.btree = this.btree
    this.pager.beginRead()
    this.schema = Schema.load(this.btree)
    this.pager.endRead()
  }

  static open(filename: string, options: { vfs?: Vfs } = {}): Database {
    return new Database(options.vfs ?? new NodeVfs(), filename)
  }

  get inTransaction(): boolean {
    return !this.autocommit
  }

  prepare(sql: string): Statement {
    const statements = parse(sql)
    if (statements.length !== 1) throw new Error(statements.length === 0 ? 'empty statement' : 'prepare takes one statement; use exec for several')
    return new Statement(this, statements[0]!)
  }

  /** Runs every statement in `sql`, discarding rows. */
  exec(sql: string): void {
    for (const explained of parse(sql)) new Statement(this, explained).run()
  }

  close(): void {
    this.pager.close()
  }

  /** @internal Compiles against the current schema, reloading it first if another connection changed it. */
  compile(explained: Explained): Program {
    if (this.autocommit) {
      this.pager.beginRead()
      if (this.btree.getSchemaCookie() !== this.schema.cookie) this.schema = Schema.load(this.btree)
      this.pager.endRead()
    }
    return compile(explained.statement, this.schema)
  }

  /** @internal What the VDBE asks of the connection. */
  readonly context: VdbeContext = {
    btree: null as unknown as Btree, // set in the constructor
    beginTransaction: (write) => {
      if (!write) return this.pager.beginRead()
      this.pager.beginWrite()
      this.btree.initialize() // a new database: write page 1
      this.pager.beginStatement()
    },
    reloadSchema: () => {
      this.schema = Schema.load(this.btree)
    },
    autoCommit: (on, rollback) => {
      if (!on) {
        if (!this.autocommit) throw new Error('cannot start a transaction within a transaction')
        this.autocommit = false
        return
      }
      if (this.autocommit) throw new Error(`cannot ${rollback ? 'rollback' : 'commit'} - no transaction is active`)
      this.autocommit = true
      if (rollback) this.rollback()
      else this.pager.commit()
    },
  }

  /** @internal The statement ran to the end. */
  finish(): void {
    if (this.autocommit) this.pager.commit()
    else this.pager.releaseStatement()
  }

  /** @internal The statement failed. */
  fail(): void {
    if (this.autocommit) this.rollback()
    else {
      this.pager.rollbackStatement()
      this.btree.generation++
      this.schema = Schema.load(this.btree)
    }
  }

  private rollback(): void {
    this.pager.rollback()
    this.btree.generation++
    this.pager.beginRead()
    this.schema = Schema.load(this.btree)
    this.pager.endRead()
  }
}

export class Statement {
  private compiled: Program
  private readonly db: Database
  private readonly explained: Explained

  constructor(db: Database, explained: Explained) {
    this.db = db
    this.explained = explained
    this.compiled = db.compile(explained)
  }

  /** The compiled program (what EXPLAIN lists). */
  get program(): Program {
    return this.compiled
  }

  get columns(): string[] {
    if (this.explained.explain === 'bytecode') return ['addr', 'opcode', 'p1', 'p2', 'p3', 'p4', 'p5', 'comment']
    if (this.explained.explain === 'plan') return ['id', 'parent', 'notused', 'detail']
    return this.compiled.columnNames
  }

  all(...params: unknown[]): Row[] {
    return [...this.iterate(...params)]
  }

  get(...params: unknown[]): Row | undefined {
    for (const row of this.iterate(...params)) return row
    return undefined
  }

  run(...params: unknown[]): RunResult {
    const result = { changes: 0, lastInsertRowid: 0n }
    for (const _ of this.execute(params.map(fromJs), result)) {
      // rows are discarded
    }
    return { changes: result.changes, lastInsertRowid: toJs(result.lastInsertRowid) as number | bigint }
  }

  iterate(...params: unknown[]): Generator<Row> {
    return this.execute(params.map(fromJs), null)
  }

  private *execute(params: SqlValue[], result: { changes: number; lastInsertRowid: bigint } | null): Generator<Row> {
    if (this.explained.explain === 'none' && params.length < this.explained.paramCount) throw new Error(`missing parameter: expected ${this.explained.paramCount}, got ${params.length}`)
    const names = this.columns
    const toRow = (values: unknown[]) => Object.fromEntries(names.map((name, i) => [name, values[i] as Value]))

    if (this.explained.explain === 'bytecode') {
      for (const [addr, op] of this.compiled.ops.entries()) {
        yield toRow([addr, op.opcode, op.p1, op.p2, op.p3, op.p4 === null ? null : formatP4(op.p4), op.p5, op.comment || null])
      }
      return
    }
    if (this.explained.explain === 'plan') {
      for (const [i, detail] of this.compiled.plan.entries()) yield toRow([i + 2, 0, 0, detail])
      return
    }

    for (let attempt = 0; ; attempt++) {
      const vm = new Vdbe(this.compiled, this.db.context, params)
      let failed = false
      try {
        while (vm.step() === 'row') yield toRow(vm.row.map(toJs))
      } catch (error) {
        failed = true
        this.db.fail()
        if (error instanceof SchemaChangedError && attempt === 0) {
          this.compiled = this.db.compile(this.explained)
          continue
        }
        throw error
      } finally {
        // Also when the caller stops early (get(), break): the statement ends here.
        if (!failed) this.db.finish()
        if (result !== null) {
          result.changes = vm.changes
          result.lastInsertRowid = vm.lastInsertRowid
        }
      }
      return
    }
  }
}

function fromJs(value: unknown): SqlValue {
  if (value === null || value === undefined) return null
  if (typeof value === 'number') return Number.isInteger(value) ? BigInt(value) : value
  if (typeof value === 'boolean') return value ? 1n : 0n
  if (typeof value === 'bigint' || typeof value === 'string' || value instanceof Uint8Array) return value
  throw new Error(`cannot bind a value of type ${typeof value}`)
}

function toJs(value: SqlValue): Value {
  if (typeof value === 'bigint' && value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER)) return Number(value)
  return value
}
