/**
 * Records: how a row becomes bytes (the "record format", vdbeaux.c).
 *
 *   (42, 'Ada', NULL, 3.5)
 *
 *   ┌─ header ───────────────────────┬─ body ─────────────────────────────┐
 *   │ 05   01      13      00   07   │ 2a   41 64 61   ─   40 0c 00 ... 00 │
 *   │ size int8   text(3)  null real │ 42   'Ada'          3.5 (8 bytes)    │
 *   └────────────────────────────────┴────────────────────────────────────┘
 *
 * The header lists a "serial type" per column: its type and its length.
 * Small integers take one byte, 0 and 1 take none at all, NULL takes
 * none. A column's declared type does not fix its storage: any column can
 * hold any value (SQLite's "dynamic typing"; affinity only nudges values,
 * see ./vdbe/values.ts).
 *
 * Varints: 1 to 9 bytes, big-endian, 7 bits per byte with the high bit
 * meaning "more follows"; the ninth byte has 8 bits, so 64-bit values fit.
 *
 * Index keys are records too, compared column by column in this order:
 * NULL < numbers < text < blob.
 */

/** INTEGER is a bigint, REAL a number: SQLite keeps them apart (5 / 2 is 2, 5.0 / 2 is 2.5). */
export type SqlValue = null | bigint | number | string | Uint8Array

const encoder = new TextEncoder()
const decoder = new TextDecoder()

export function getVarint(buffer: Uint8Array, offset: number): [value: bigint, length: number] {
  let value = 0n
  for (let i = 0; i < 8; i++) {
    const byte = buffer[offset + i]!
    value = (value << 7n) | BigInt(byte & 0x7f)
    if ((byte & 0x80) === 0) return [BigInt.asIntN(64, value), i + 1]
  }
  value = (value << 8n) | BigInt(buffer[offset + 8]!)
  return [BigInt.asIntN(64, value), 9]
}

/** For sizes and counts: always small. */
export function getVarint32(buffer: Uint8Array, offset: number): [value: number, length: number] {
  const [value, length] = getVarint(buffer, offset)
  return [Number(value), length]
}

export function putVarint(input: bigint | number): Uint8Array {
  let value = BigInt.asUintN(64, BigInt(input))
  if (value > 0x00ffffffffffffffn) {
    const out = new Uint8Array(9)
    out[8] = Number(value & 0xffn)
    value >>= 8n
    for (let i = 7; i >= 0; i--) {
      out[i] = Number(value & 0x7fn) | 0x80
      value >>= 7n
    }
    return out
  }
  const bytes: number[] = []
  do {
    bytes.unshift(Number(value & 0x7fn))
    value >>= 7n
  } while (value > 0n)
  for (let i = 0; i < bytes.length - 1; i++) bytes[i]! |= 0x80
  return Uint8Array.from(bytes)
}

export function varintLength(value: bigint | number): number {
  return putVarint(value).length
}

/** Bytes of each integer serial type (1..6). */
const intSizes = [0, 1, 2, 3, 4, 6, 8]

function serialTypeFor(value: SqlValue): number {
  if (value === null) return 0
  if (typeof value === 'bigint') {
    if (value === 0n) return 8
    if (value === 1n) return 9
    for (let type = 1; type <= 6; type++) {
      const bits = BigInt(intSizes[type]! * 8)
      if (value >= -(1n << (bits - 1n)) && value < 1n << (bits - 1n)) return type
    }
    return 6
  }
  if (typeof value === 'number') return 7
  if (typeof value === 'string') return 13 + 2 * encoder.encode(value).length
  return 12 + 2 * value.length
}

function serialTypeLength(type: number): number {
  if (type >= 12) return (type - (type % 2 === 0 ? 12 : 13)) / 2
  if (type === 7) return 8
  return intSizes[type] ?? 0
}

export function encodeRecord(values: SqlValue[]): Uint8Array {
  const types = values.map(serialTypeFor)
  const typeBytes = types.map((type) => putVarint(type))
  const typesLength = typeBytes.reduce((n, bytes) => n + bytes.length, 0)
  // The header size counts itself: try a 1-byte size first.
  let headerSize = typesLength + 1
  if (varintLength(headerSize) > 1) headerSize = typesLength + varintLength(typesLength + 2)
  const bodyLength = types.reduce((n, type) => n + serialTypeLength(type), 0)
  const out = new Uint8Array(headerSize + bodyLength)
  let offset = 0
  out.set(putVarint(headerSize), 0)
  offset += varintLength(headerSize)
  for (const bytes of typeBytes) {
    out.set(bytes, offset)
    offset += bytes.length
  }
  values.forEach((value, i) => {
    const type = types[i]!
    if (type >= 1 && type <= 6) {
      let v = BigInt.asUintN(intSizes[type]! * 8, value as bigint)
      for (let j = intSizes[type]! - 1; j >= 0; j--) {
        out[offset + j] = Number(v & 0xffn)
        v >>= 8n
      }
    } else if (type === 7) {
      new DataView(out.buffer, out.byteOffset).setFloat64(offset, value as number)
    } else if (type >= 12) {
      out.set(typeof value === 'string' ? encoder.encode(value) : (value as Uint8Array), offset)
    }
    offset += serialTypeLength(type)
  })
  return out
}

export function decodeRecord(record: Uint8Array): SqlValue[] {
  const [headerSize, n] = getVarint32(record, 0)
  const types: number[] = []
  for (let offset = n; offset < headerSize; ) {
    const [type, length] = getVarint32(record, offset)
    types.push(type)
    offset += length
  }
  const values: SqlValue[] = []
  let offset = headerSize
  for (const type of types) {
    const length = serialTypeLength(type)
    if (type === 0) values.push(null)
    else if (type === 8) values.push(0n)
    else if (type === 9) values.push(1n)
    else if (type <= 6) {
      let v = 0n
      for (let j = 0; j < length; j++) v = (v << 8n) | BigInt(record[offset + j] ?? 0)
      values.push(BigInt.asIntN(length * 8, v))
    } else if (type === 7) {
      values.push(new DataView(record.buffer, record.byteOffset).getFloat64(offset))
    } else if (type % 2 === 1) {
      values.push(decoder.decode(record.subarray(offset, offset + length)))
    } else {
      values.push(record.slice(offset, offset + length))
    }
    offset += length
  }
  return values
}

function typeRank(value: SqlValue): number {
  if (value === null) return 0
  if (typeof value === 'bigint' || typeof value === 'number') return 1
  if (typeof value === 'string') return 2
  return 3
}

/** The BINARY collation: NULL < numbers (by value) < text (by bytes) < blob (by bytes). */
export function compareValues(a: SqlValue, b: SqlValue): number {
  const rankA = typeRank(a)
  const rankB = typeRank(b)
  if (rankA !== rankB) return rankA - rankB
  if (rankA === 0) return 0
  if (rankA === 1) {
    if (typeof a === 'bigint' && typeof b === 'bigint') return a < b ? -1 : a > b ? 1 : 0
    const x = Number(a)
    const y = Number(b)
    return x < y ? -1 : x > y ? 1 : 0
  }
  if (rankA === 2) return compareBytes(encoder.encode(a as string), encoder.encode(b as string))
  return compareBytes(a as Uint8Array, b as Uint8Array)
}

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length)
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return a[i]! - b[i]!
  return a.length - b.length
}

/**
 * Compares two keys column by column. Only the columns both have are
 * compared, so a shorter key is a prefix: equal to every entry it starts.
 * `desc[i]` reverses column i (ORDER BY ... DESC).
 */
export function compareKeys(a: SqlValue[], b: SqlValue[], desc?: boolean[]): number {
  const n = Math.min(a.length, b.length)
  for (let i = 0; i < n; i++) {
    const c = compareValues(a[i]!, b[i]!)
    if (c !== 0) return desc?.[i] ? -c : c
  }
  return 0
}
