/**
 * Values in the virtual machine: types, affinity, arithmetic, functions.
 *
 * A value has one of five storage classes: NULL, INTEGER (a bigint here),
 * REAL (a number), TEXT, BLOB. A column's declared type does not restrict
 * what it holds; it gives the column an *affinity*, a preference applied
 * when a value is stored or compared:
 *
 *   CREATE TABLE t(n INTEGER, s TEXT)
 *   INSERT INTO t VALUES ('42', 42)      stores  n = 42 (integer), s = '42' (text)
 *   INSERT INTO t VALUES ('abc', x'00')  stores  n = 'abc', s = x'00'  (no conversion possible)
 *
 * Affinity from the declared type (first matching rule):
 *   contains INT → INTEGER · CHAR, CLOB, TEXT → TEXT · BLOB or nothing → BLOB
 *   REAL, FLOA, DOUB → REAL · anything else → NUMERIC
 *
 * The letters are the original's, as EXPLAIN shows them in an affinity
 * string ("DB" = INTEGER, TEXT).
 */
import { compareValues, type SqlValue } from '../record.ts'

export type Affinity = 'A' | 'B' | 'C' | 'D' | 'E' // BLOB, TEXT, NUMERIC, INTEGER, REAL

export function affinityOf(declaredType: string): Affinity {
  const type = declaredType.toUpperCase()
  if (type.includes('INT')) return 'D'
  if (type.includes('CHAR') || type.includes('CLOB') || type.includes('TEXT')) return 'B'
  if (type.includes('BLOB') || type === '') return 'A'
  if (type.includes('REAL') || type.includes('FLOA') || type.includes('DOUB')) return 'E'
  return 'C'
}

const isNumericAffinity = (affinity: Affinity) => affinity === 'C' || affinity === 'D' || affinity === 'E'

/** The affinity a comparison applies to its operands (see "Type conversions prior to comparison"). */
export function comparisonAffinity(left: Affinity, right: Affinity): Affinity {
  if (isNumericAffinity(left) || isNumericAffinity(right)) return 'C'
  if (left === 'B' || right === 'B') return 'B'
  return 'A'
}

const MIN_INT = -(2n ** 63n)
const MAX_INT = 2n ** 63n - 1n

/** A number written as text, if the whole text is one ("  12 " yes, "12abc" no). */
function parseNumericText(text: string): bigint | number | null {
  const trimmed = text.trim()
  if (/^[+-]?[0-9]+$/.test(trimmed)) {
    const value = BigInt(trimmed)
    return value >= MIN_INT && value <= MAX_INT ? value : Number(trimmed)
  }
  if (/^[+-]?([0-9]+\.?[0-9]*|\.[0-9]+)([eE][+-]?[0-9]+)?$/.test(trimmed)) return Number(trimmed)
  return null
}

function realToIntegerIfExact(value: number): bigint | number {
  if (Number.isInteger(value) && value >= -9.2e18 && value <= 9.2e18) return BigInt(value)
  return value
}

export function applyAffinity(value: SqlValue, affinity: Affinity): SqlValue {
  switch (affinity) {
    case 'B':
      return typeof value === 'bigint' || typeof value === 'number' ? toText(value) : value
    case 'C':
    case 'D': {
      if (typeof value === 'string') {
        const numeric = parseNumericText(value)
        if (numeric === null) return value
        return typeof numeric === 'number' ? realToIntegerIfExact(numeric) : numeric
      }
      return typeof value === 'number' ? realToIntegerIfExact(value) : value
    }
    case 'E': {
      if (typeof value === 'string') {
        const numeric = parseNumericText(value)
        return numeric === null ? value : Number(numeric)
      }
      return typeof value === 'bigint' ? Number(value) : value
    }
    default:
      return value
  }
}

/** How SQLite prints a REAL: 15 significant digits, always with a decimal point. */
function realToText(value: number): string {
  if (Number.isNaN(value)) return 'NaN'
  if (!Number.isFinite(value)) return value > 0 ? 'Inf' : '-Inf'
  if (Number.isInteger(value) && Math.abs(value) < 1e15) return value.toFixed(1)
  let text = value.toPrecision(15)
  if (text.includes('e')) {
    let [mantissa, exponent] = text.split('e') as [string, string]
    if (mantissa.includes('.')) mantissa = mantissa.replace(/0+$/, '').replace(/\.$/, '.0')
    else mantissa += '.0'
    const sign = exponent.startsWith('-') ? '-' : '+'
    return `${mantissa}e${sign}${exponent.replace(/^[+-]/, '').padStart(2, '0')}`
  }
  if (text.includes('.')) text = text.replace(/0+$/, '').replace(/\.$/, '.0')
  return text
}

export function toText(value: SqlValue): string {
  if (value === null) return ''
  if (typeof value === 'bigint') return value.toString()
  if (typeof value === 'number') return realToText(value)
  if (typeof value === 'string') return value
  return new TextDecoder().decode(value)
}

/** The numeric value used by arithmetic: text is read as far as it looks like a number ('12abc' is 12). */
export function toNumeric(value: SqlValue): bigint | number | null {
  if (value === null) return null
  if (typeof value === 'bigint' || typeof value === 'number') return value
  const text = toText(value)
  const prefix = text.trim().match(/^[+-]?([0-9]+\.?[0-9]*|\.[0-9]+)([eE][+-]?[0-9]+)?/)
  if (prefix === null) return 0n
  return parseNumericText(prefix[0]) ?? 0n
}

export function toInteger(value: SqlValue): bigint | null {
  const n = toNumeric(value)
  if (n === null) return null
  return typeof n === 'bigint' ? n : BigInt(Math.trunc(n))
}

/** Truthiness, as for WHERE: NULL is neither (null), otherwise "numerically non-zero". */
export function toBoolean(value: SqlValue): boolean | null {
  const n = toNumeric(value)
  if (n === null) return null
  return typeof n === 'bigint' ? n !== 0n : n !== 0
}

function inIntRange(value: bigint): boolean {
  return value >= MIN_INT && value <= MAX_INT
}

/** + - * / %: integers stay integers (overflowing to REAL); division by zero is NULL. */
export function arithmetic(op: '+' | '-' | '*' | '/' | '%', a: SqlValue, b: SqlValue): SqlValue {
  const x = toNumeric(a)
  const y = toNumeric(b)
  if (x === null || y === null) return null
  if (op === '%') {
    const ix = typeof x === 'bigint' ? x : BigInt(Math.trunc(x))
    const iy = typeof y === 'bigint' ? y : BigInt(Math.trunc(y))
    if (iy === 0n) return null
    const r = ix % iy
    return typeof x === 'number' || typeof y === 'number' ? Number(r) : r
  }
  if (typeof x === 'bigint' && typeof y === 'bigint') {
    let r: bigint
    if (op === '+') r = x + y
    else if (op === '-') r = x - y
    else if (op === '*') r = x * y
    else {
      if (y === 0n) return null
      r = x / y // truncates, as C does
    }
    return inIntRange(r) ? r : arithmetic(op, Number(x), Number(y))
  }
  const fx = Number(x)
  const fy = Number(y)
  if (op === '+') return fx + fy
  if (op === '-') return fx - fy
  if (op === '*') return fx * fy
  return fy === 0 ? null : fx / fy
}

/** A comparison: true, false, or NULL when either side is NULL. */
export function compareWithAffinity(a: SqlValue, b: SqlValue, affinity: Affinity): number | null {
  if (a === null || b === null) return null
  if (affinity !== 'A') {
    a = applyAffinity(a, affinity)
    b = applyAffinity(b, affinity)
  }
  return compareValues(a, b)
}

/** LIKE: % matches any run, _ one character, ASCII letters ignore case. */
export function like(pattern: SqlValue, value: SqlValue): SqlValue {
  if (pattern === null || value === null) return null
  const source = toText(pattern)
  let regex = '^'
  for (const c of source) {
    if (c === '%') regex += '[\\s\\S]*'
    else if (c === '_') regex += '[\\s\\S]'
    else regex += c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(regex + '$', 'i').test(toText(value)) ? 1n : 0n
}

export function typeName(value: SqlValue): string {
  if (value === null) return 'null'
  if (typeof value === 'bigint') return 'integer'
  if (typeof value === 'number') return 'real'
  if (typeof value === 'string') return 'text'
  return 'blob'
}

/** Scalar functions (a few of func.c's). */
export const scalarFunctions: Record<string, (args: SqlValue[]) => SqlValue> = {
  length: ([x]) => (x == null ? null : x instanceof Uint8Array ? BigInt(x.length) : BigInt([...toText(x)].length)),
  upper: ([x]) => (x == null ? null : toText(x).toUpperCase()),
  lower: ([x]) => (x == null ? null : toText(x).toLowerCase()),
  abs: ([x]) => {
    const n = toNumeric(x ?? null)
    if (n === null) return null
    return typeof n === 'bigint' ? (n < 0n ? -n : n) : Math.abs(n)
  },
  typeof: ([x]) => typeName(x ?? null),
  coalesce: (args) => args.find((x) => x !== null) ?? null,
  ifnull: (args) => args.find((x) => x !== null) ?? null,
  substr: ([x, start, length]) => {
    if (x == null || start == null) return null
    const chars = [...toText(x)]
    let from = Number(toInteger(start))
    from = from > 0 ? from - 1 : from < 0 ? Math.max(chars.length + from, 0) : 0
    const count = length == null ? chars.length : Number(toInteger(length))
    return chars.slice(from, from + Math.max(count, 0)).join('')
  },
}

/** Aggregates: an accumulator fed by AggStep, read by AggFinal. */
export interface Accumulator {
  step(args: SqlValue[]): void
  final(): SqlValue
}

/**
 * sum(), total() and avg() share one running sum: exact while every value
 * is an integer, otherwise a REAL sum with Kahan-Babuska-Neumaier
 * compensation (as the original since 3.43), so that adding 0.1 ten times
 * gives 1.0.
 */
function runningSum() {
  let integer: bigint | null = 0n
  let real = 0
  let compensation = 0
  let count = 0
  const addReal = (x: number) => {
    const t = real + x
    compensation += Math.abs(real) >= Math.abs(x) ? real - t + x : x - t + real
    real = t
  }
  return {
    add(value: SqlValue) {
      if (value === null) return
      const n = toNumeric(value) ?? 0
      count++
      if (typeof n === 'bigint' && integer !== null) {
        const next = integer + n
        if (next < MIN_INT || next > MAX_INT) throw new Error('integer overflow')
        integer = next
        return
      }
      if (integer !== null) {
        addReal(Number(integer))
        integer = null
      }
      addReal(Number(n))
    },
    get count() {
      return count
    },
    /** The sum: an integer if every value was one. */
    get value(): bigint | number {
      return integer ?? real + compensation
    },
  }
}

export const aggregateFunctions: Record<string, () => Accumulator> = {
  count: () => {
    let n = 0n
    return { step: (args) => void (args.length === 0 || args[0] !== null ? n++ : 0), final: () => n }
  },
  sum: () => {
    const sum = runningSum()
    return { step: ([x]) => sum.add(x ?? null), final: () => (sum.count === 0 ? null : sum.value) } // NULL for no rows: sum() is not total()
  },
  total: () => {
    const sum = runningSum()
    return { step: ([x]) => sum.add(x ?? null), final: () => Number(sum.value) }
  },
  avg: () => {
    const sum = runningSum()
    return { step: ([x]) => sum.add(x ?? null), final: () => (sum.count === 0 ? null : Number(sum.value) / sum.count) }
  },
  min: () => extreme(-1),
  max: () => extreme(1),
}

function extreme(sign: 1 | -1): Accumulator {
  let best: SqlValue = null
  return {
    step: ([x]) => {
      if (x == null) return
      if (best === null || compareValues(x, best) * sign > 0) best = x
    },
    final: () => best,
  }
}
