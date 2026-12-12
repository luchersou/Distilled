/**
 * A compiled statement: a list of instructions for the VDBE.
 *
 * Every instruction has an opcode and up to five operands, P1 to P5, like
 * the original (vdbe.h). P1-P3 are numbers: registers, cursors, jump
 * targets. P4 is anything else: a string, a function name, an affinity
 * string. EXPLAIN prints the list.
 *
 * The builder hands out registers and cursor numbers and patches forward
 * jumps: emit the jump with a placeholder, `jumpHere(addr)` once the
 * target is known.
 */
export interface Op {
  opcode: string
  p1: number
  p2: number
  p3: number
  p4: unknown
  p5: number
  comment: string
}

export interface Program {
  ops: Op[]
  columnNames: string[]
  /** Statements that write: the database checks the schema cookie, commits, etc. */
  writes: boolean
  /** EXPLAIN QUERY PLAN lines. */
  plan: string[]
}

export class ProgramBuilder {
  readonly ops: Op[] = []
  private nextRegister = 1
  private nextCursor = 0
  readonly plan: string[] = []

  emit(opcode: string, p1 = 0, p2 = 0, p3 = 0, p4: unknown = null, p5 = 0, comment = ''): number {
    this.ops.push({ opcode, p1, p2, p3, p4, p5, comment })
    return this.ops.length - 1
  }

  /** The address of the next instruction. */
  get here(): number {
    return this.ops.length
  }

  /** Points the jump at `addr` (its P2) to the next instruction. */
  jumpHere(addr: number): void {
    this.ops[addr]!.p2 = this.ops.length
  }

  /** Same, for jumps that keep their target in another operand (Jump uses P1-P3). */
  setOperand(addr: number, operand: 'p1' | 'p2' | 'p3', target = this.ops.length): void {
    this.ops[addr]![operand] = target
  }

  register(count = 1): number {
    const first = this.nextRegister
    this.nextRegister += count
    return first
  }

  cursor(): number {
    return this.nextCursor++
  }
}

/** EXPLAIN's listing, aligned like the sqlite3 shell's. */
export function formatProgram(ops: Op[]): string {
  const rows = ops.map((op, addr) => [
    String(addr),
    op.opcode,
    String(op.p1),
    String(op.p2),
    String(op.p3),
    formatP4(op.p4),
    String(op.p5),
    op.comment,
  ])
  const header = ['addr', 'opcode', 'p1', 'p2', 'p3', 'p4', 'p5', 'comment']
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((row) => row[i]!.length)))
  const line = (cells: string[]) => cells.map((cell, i) => cell.padEnd(widths[i]!)).join('  ').trimEnd()
  return [line(header), line(widths.map((w) => '-'.repeat(w))), ...rows.map(line)].join('\n')
}

export function formatP4(p4: unknown): string {
  if (p4 === null || p4 === undefined) return ''
  if (typeof p4 === 'bigint') return p4.toString()
  if (p4 instanceof Uint8Array) return `x'${Buffer.from(p4).toString('hex')}'`
  if (Array.isArray(p4)) return p4.map((x) => (x ? 'DESC' : 'ASC')).join(',')
  if (typeof p4 === 'object') return (p4 as { label?: string }).label ?? ''
  return String(p4)
}
