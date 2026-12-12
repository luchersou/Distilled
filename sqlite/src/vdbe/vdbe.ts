/**
 * The VDBE: the virtual machine that runs a compiled statement.
 *
 *   SELECT name FROM users WHERE age > 30
 *
 *   0  Init        0  8            jump to the setup at the end
 *   1  OpenRead    0  2  2         cursor 0 on the b-tree at page 2
 *   2  Rewind      0  7            to the first row; empty table: go to 7
 *   3    Column    0  1  1         r[1] = age
 *   4    Gt        1  2  3         r[3] = r[1] > r[2]     (r[2] = 30)
 *   5    IfNot     3  6            ...
 *   6    ResultRow 4  1            a row for the caller: step() returns here
 *   7  Next        0  3            next row, back to 3
 *   8  Halt
 *
 * A register machine: values live in numbered registers, cursors point
 * into b-trees (or sorters), and each instruction does one small thing.
 * `step()` runs until a ResultRow (one row for the caller, like
 * sqlite3_step returning SQLITE_ROW) or a Halt (SQLITE_DONE).
 *
 * Simplification: comparisons store 1, 0 or NULL in a register, as the
 * arithmetic opcodes do; the original's comparisons jump directly.
 */
import { Cursor, type Btree } from '../btree.ts'
import { compareKeys, decodeRecord, encodeRecord, type SqlValue } from '../record.ts'
import type { Op, Program } from './program.ts'
import {
  aggregateFunctions,
  applyAffinity,
  arithmetic,
  compareWithAffinity,
  like,
  scalarFunctions,
  toBoolean,
  toText,
  type Accumulator,
  type Affinity,
} from './values.ts'

/** What the VM needs from the database connection. */
export interface VdbeContext {
  btree: Btree
  /** Starts a read or write transaction (and a statement savepoint for writes). */
  beginTransaction(write: boolean): void
  reloadSchema(): void
  /** BEGIN (on = false), COMMIT (on = true), ROLLBACK (on = true, rollback = true). */
  autoCommit(on: boolean, rollback: boolean): void
}

/** The schema changed since the statement was compiled: compile it again. */
export class SchemaChangedError extends Error {}

/** A sorter: rows collected, sorted by a key prefix, read back in order (a temp b-tree in the original). */
interface Sorter {
  kind: 'sorter'
  rows: SqlValue[][]
  keyCount: number
  desc: boolean[]
  index: number
}

/** `cache`: the decoded record at the current position, dropped whenever the cursor moves. */
type VdbeCursor = { kind: 'btree'; cursor: Cursor; cache: SqlValue[] | null } | Sorter

export class Vdbe {
  private pc = 0
  private readonly registers: Array<SqlValue | unknown> = []
  private readonly cursors: VdbeCursor[] = []
  private lastCompare = 0
  row: SqlValue[] = []
  changes = 0
  lastInsertRowid = 0n
  done = false

  readonly program: Program
  private readonly ctx: VdbeContext
  private readonly params: SqlValue[]

  constructor(program: Program, ctx: VdbeContext, params: SqlValue[]) {
    this.program = program
    this.ctx = ctx
    this.params = params
  }

  private reg(i: number): SqlValue {
    return (this.registers[i] ?? null) as SqlValue
  }

  private regs(first: number, count: number): SqlValue[] {
    return Array.from({ length: count }, (_, i) => this.reg(first + i))
  }

  private btreeCursor(i: number): Extract<VdbeCursor, { kind: 'btree' }> {
    const c = this.cursors[i]
    if (c === undefined || c.kind !== 'btree') throw new Error(`cursor ${i} is not a b-tree cursor`)
    return c
  }

  /** The current row or entry of a cursor, decoded once per position. */
  private currentRecord(i: number): SqlValue[] {
    const c = this.cursors[i]!
    if (c.kind === 'sorter') return c.rows[c.index]!
    c.cache ??= decodeRecord(c.cursor.record())
    return c.cache
  }

  /** A b-tree cursor about to move: its cached record is stale. */
  private moving(i: number): Cursor {
    const c = this.btreeCursor(i)
    c.cache = null
    return c.cursor
  }

  /** Runs until the next result row ('row') or the end ('done'). */
  step(): 'row' | 'done' {
    const ops = this.program.ops
    const btree = this.ctx.btree
    for (;;) {
      const op: Op = ops[this.pc]!
      let next = this.pc + 1
      switch (op.opcode) {
        case 'Init':
        case 'Goto':
          next = op.p2
          break
        case 'Transaction':
          this.ctx.beginTransaction(op.p2 === 1)
          if (btree.getSchemaCookie() !== op.p3) throw new SchemaChangedError('database schema has changed')
          break
        case 'Halt':
          if (op.p1 !== 0) throw new Error(String(op.p4))
          this.done = true
          return 'done'
        case 'HaltIfNull':
          if (this.reg(op.p3) === null) throw new Error(String(op.p4))
          break

        // ─── Values ──────────────────────────────────────────────────
        case 'Integer':
          this.registers[op.p2] = BigInt(op.p1)
          break
        case 'Int64':
        case 'Real':
        case 'String8':
        case 'Blob':
          this.registers[op.p2] = op.p4 as SqlValue
          break
        case 'Null':
          for (let r = op.p2; r <= Math.max(op.p2, op.p3); r++) this.registers[r] = null
          break
        case 'Variable':
          this.registers[op.p2] = this.params[op.p1 - 1] ?? null
          break
        case 'Copy':
          for (let k = 0; k <= op.p3; k++) this.registers[op.p2 + k] = this.registers[op.p1 + k]
          break
        case 'Affinity': {
          const affinities = op.p4 as string
          for (let k = 0; k < op.p2; k++) {
            this.registers[op.p1 + k] = applyAffinity(this.reg(op.p1 + k), affinities[k] as Affinity)
          }
          break
        }
        case 'MustBeInt': {
          const value = applyAffinity(this.reg(op.p1), 'D')
          if (typeof value !== 'bigint') {
            if (op.p2 !== 0) next = op.p2
            else throw new Error('datatype mismatch')
          } else this.registers[op.p1] = value
          break
        }

        // ─── Expressions ─────────────────────────────────────────────
        case 'Add':
        case 'Subtract':
        case 'Multiply':
        case 'Divide':
        case 'Remainder': {
          // r[P3] = r[P2] op r[P1], as in the original.
          const symbol = { Add: '+', Subtract: '-', Multiply: '*', Divide: '/', Remainder: '%' }[op.opcode] as '+'
          this.registers[op.p3] = arithmetic(symbol, this.reg(op.p2), this.reg(op.p1))
          break
        }
        case 'Concat': {
          const a = this.reg(op.p2)
          const b = this.reg(op.p1)
          this.registers[op.p3] = a === null || b === null ? null : toText(a) + toText(b)
          break
        }
        case 'Eq':
        case 'Ne':
        case 'Lt':
        case 'Le':
        case 'Gt':
        case 'Ge': {
          const c = compareWithAffinity(this.reg(op.p1), this.reg(op.p2), (op.p4 as Affinity) ?? 'A')
          const test = { Eq: c === 0, Ne: c !== 0, Lt: c! < 0, Le: c! <= 0, Gt: c! > 0, Ge: c! >= 0 }[op.opcode]
          this.registers[op.p3] = c === null ? null : test ? 1n : 0n
          break
        }
        case 'And':
        case 'Or': {
          // Three-valued logic: NULL AND 0 is 0, NULL OR 1 is 1, otherwise NULL wins.
          const a = toBoolean(this.reg(op.p1))
          const b = toBoolean(this.reg(op.p2))
          const result =
            op.opcode === 'And'
              ? a === false || b === false ? false : a === null || b === null ? null : true
              : a === true || b === true ? true : a === null || b === null ? null : false
          this.registers[op.p3] = result === null ? null : result ? 1n : 0n
          break
        }
        case 'Not': {
          const a = toBoolean(this.reg(op.p1))
          this.registers[op.p2] = a === null ? null : a ? 0n : 1n
          break
        }
        case 'IsNull':
          if (this.reg(op.p1) === null) next = op.p2
          break
        case 'NotNull':
          if (this.reg(op.p1) !== null) next = op.p2
          break
        case 'If': {
          const a = toBoolean(this.reg(op.p1))
          if (a === true || (a === null && op.p3 !== 0)) next = op.p2
          break
        }
        case 'IfNot': {
          const a = toBoolean(this.reg(op.p1))
          if (a === false || (a === null && op.p3 !== 0)) next = op.p2
          break
        }
        case 'Function': {
          const args = this.regs(op.p1, op.p2)
          const name = op.p4 as string
          const fn = name === 'like' ? (a: SqlValue[]) => like(a[0]!, a[1]!) : scalarFunctions[name]
          if (fn === undefined) throw new Error(`no such function: ${name}`)
          this.registers[op.p3] = fn(args)
          break
        }
        case 'AggStep': {
          let acc = this.registers[op.p3] as Accumulator | null | undefined
          if (acc == null) acc = this.registers[op.p3] = aggregateFunctions[op.p4 as string]!()
          acc.step(this.regs(op.p1, op.p2))
          break
        }
        case 'AggFinal': {
          const acc = (this.registers[op.p1] as Accumulator | null) ?? aggregateFunctions[op.p4 as string]!()
          this.registers[op.p1] = acc.final()
          break
        }

        // ─── Control flow ────────────────────────────────────────────
        case 'Gosub':
          this.registers[op.p1] = BigInt(this.pc + 1)
          next = op.p2
          break
        case 'Return':
          next = Number(this.reg(op.p1))
          break
        case 'Compare':
          this.lastCompare = compareKeys(this.regs(op.p1, op.p3), this.regs(op.p2, op.p3))
          break
        case 'Jump':
          next = this.lastCompare < 0 ? op.p1 : this.lastCompare === 0 ? op.p2 : op.p3
          break
        case 'DecrJumpZero': {
          const n = (this.reg(op.p1) as bigint) - 1n
          this.registers[op.p1] = n
          if (n === 0n) next = op.p2
          break
        }
        case 'IfPos': {
          const n = this.reg(op.p1) as bigint
          if (n > 0n) {
            this.registers[op.p1] = n - BigInt(op.p3)
            next = op.p2
          }
          break
        }
        case 'ResultRow':
          this.row = this.regs(op.p1, op.p2)
          this.pc = next
          return 'row'

        // ─── Cursors ─────────────────────────────────────────────────
        case 'OpenRead':
        case 'OpenWrite':
          // P5 = 2: the root page number is in register P2 (a b-tree created by this statement).
          this.cursors[op.p1] = { kind: 'btree', cursor: btree.cursor(op.p5 & 2 ? Number(this.reg(op.p2)) : op.p2), cache: null }
          break
        case 'Rewind':
          if (!this.moving(op.p1).first()) next = op.p2
          break
        case 'Next':
          if (this.moving(op.p1).next()) next = op.p2
          break
        case 'Column':
          this.registers[op.p3] = this.currentRecord(op.p1)[op.p2] ?? null
          break
        case 'RealAffinity': {
          // REAL columns may hold integral values as integers on disk (the original saves space so): read them as REAL.
          const value = this.reg(op.p1)
          if (typeof value === 'bigint') this.registers[op.p1] = Number(value)
          break
        }
        case 'Rowid':
          this.registers[op.p2] = this.btreeCursor(op.p1).cursor.rowid()
          break
        case 'SeekRowid':
        case 'NotExists': {
          const rowid = applyAffinity(this.reg(op.p3), 'D')
          if (typeof rowid !== 'bigint' || !this.moving(op.p1).seekRowid(rowid)) next = op.p2
          break
        }
        case 'NewRowid':
          this.registers[op.p2] = btree.maxRowid(this.btreeCursor(op.p1).cursor.root) + 1n
          break
        case 'MakeRecord': {
          this.registers[op.p3] = encodeRecord(this.regs(op.p1, op.p2))
          break
        }
        case 'Insert': {
          const rowid = this.reg(op.p3) as bigint
          btree.insert(this.btreeCursor(op.p1).cursor.root, rowid, this.reg(op.p2) as Uint8Array)
          if (op.p5 & 1) this.changes++
          if (op.p5 & 2) this.lastInsertRowid = rowid
          break
        }
        case 'Delete':
          btree.delete(this.btreeCursor(op.p1).cursor.root, this.reg(op.p3) as bigint)
          if (op.p5 & 1) this.changes++
          break
        case 'IdxInsert':
          btree.indexInsert(this.btreeCursor(op.p1).cursor.root, this.reg(op.p2) as Uint8Array)
          break
        case 'IdxDelete':
          btree.indexDelete(this.btreeCursor(op.p1).cursor.root, this.regs(op.p2, op.p3))
          break
        case 'SeekGE':
        case 'SeekGT': {
          const key = this.regs(op.p3, op.p4 as number)
          if (!this.moving(op.p1).seekIndex(key, op.opcode === 'SeekGE' ? 'GE' : 'GT')) next = op.p2
          break
        }
        case 'IdxGT':
        case 'IdxGE':
        case 'IdxLT':
        case 'IdxLE': {
          const n = op.p4 as number
          const c = compareKeys(this.currentRecord(op.p1).slice(0, n), this.regs(op.p3, n))
          const jump = { IdxGT: c > 0, IdxGE: c >= 0, IdxLT: c < 0, IdxLE: c <= 0 }[op.opcode]
          if (jump) next = op.p2
          break
        }
        case 'IdxRowid': {
          const record = this.currentRecord(op.p1)
          this.registers[op.p2] = record[record.length - 1]!
          break
        }
        case 'NoConflict': {
          // Jumps if no entry starts with the key. A key with a NULL never conflicts.
          const key = this.regs(op.p3, op.p4 as number)
          const cursor = this.moving(op.p1)
          if (key.includes(null) || !cursor.seekIndex(key, 'GE') || compareKeys(decodeRecord(cursor.record()), key) !== 0) {
            next = op.p2
          }
          break
        }

        // ─── Sorters and row sets ────────────────────────────────────
        case 'SorterOpen':
          this.cursors[op.p1] = { kind: 'sorter', rows: [], keyCount: op.p2, desc: (op.p4 as boolean[]) ?? [], index: 0 }
          break
        case 'SorterInsert':
          ;(this.cursors[op.p1] as Sorter).rows.push(decodeRecord(this.reg(op.p2) as Uint8Array))
          break
        case 'SorterSort': {
          const sorter = this.cursors[op.p1] as Sorter
          // A stable sort on the key columns only: ties keep insertion order.
          sorter.rows.sort((a, b) => compareKeys(a.slice(0, sorter.keyCount), b.slice(0, sorter.keyCount), sorter.desc))
          sorter.index = 0
          if (sorter.rows.length === 0) next = op.p2
          break
        }
        case 'SorterNext': {
          const sorter = this.cursors[op.p1] as Sorter
          if (++sorter.index < sorter.rows.length) next = op.p2
          break
        }
        case 'RowSetAdd': {
          const set = (this.registers[op.p1] as bigint[] | null) ?? (this.registers[op.p1] = [])
          set.push(this.reg(op.p2) as bigint)
          break
        }
        case 'RowSetRead': {
          const set = this.registers[op.p1] as bigint[] | null
          if (set == null || set.length === 0) next = op.p2
          else this.registers[op.p3] = set.shift()!
          break
        }

        // ─── Schema ──────────────────────────────────────────────────
        case 'CreateBtree':
          this.registers[op.p2] = BigInt(btree.createTree(op.p3 === 1 ? 'table' : 'index'))
          break
        case 'Destroy':
          btree.dropTree(op.p1)
          break
        case 'SetCookie':
          btree.setSchemaCookie(op.p3)
          break
        case 'ParseSchema':
          this.ctx.reloadSchema()
          break
        case 'AutoCommit':
          this.ctx.autoCommit(op.p1 === 1, op.p2 === 1)
          break

        default:
          throw new Error(`unknown opcode ${op.opcode}`)
      }
      this.pc = next
    }
  }
}
