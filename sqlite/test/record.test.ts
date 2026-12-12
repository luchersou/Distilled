import { describe, expect, it } from 'vitest'
import { compareValues, decodeRecord, encodeRecord, getVarint, putVarint, type SqlValue } from '../src/record.ts'

describe('varints', () => {
  it('round-trip, from 1 to 9 bytes', () => {
    const cases: Array<[bigint, number]> = [
      [0n, 1],
      [127n, 1],
      [128n, 2],
      [16383n, 2],
      [16384n, 3],
      [2n ** 56n - 1n, 8],
      [2n ** 56n, 9],
      [2n ** 63n - 1n, 9],
      [-1n, 9],
      [-(2n ** 63n), 9],
    ]
    for (const [value, length] of cases) {
      const bytes = putVarint(value)
      expect(bytes.length).toBe(length)
      expect(getVarint(bytes, 0)).toEqual([value, length])
    }
  })

  it('uses the high bit as "more bytes follow", big-endian', () => {
    expect([...putVarint(300)]).toEqual([0x82, 0x2c]) // 300 = 0b10_0101100
  })
})

describe('records', () => {
  it('have a header of serial types, then the values', () => {
    // header size 5, NULL (0), integer 0 (8), integer 1 (9), text of 1 byte (13 + 2*1), then 'a'
    expect([...encodeRecord([null, 0n, 1n, 'a'])]).toEqual([5, 0, 8, 9, 15, 0x61])
  })

  it('pick the smallest integer size', () => {
    const types = (value: bigint) => encodeRecord([value])[1]
    expect([types(2n), types(200n), types(40000n), types(2n ** 24n), types(2n ** 40n), types(2n ** 50n)]).toEqual([1, 2, 3, 4, 5, 6])
  })

  it('round-trip every storage class', () => {
    const values: SqlValue[] = [null, 0n, 1n, -5n, 300n, 2n ** 62n, 3.25, -0.5, '', 'héllo ✓', new Uint8Array([1, 2, 3]), 'x'.repeat(5000)]
    expect(decodeRecord(encodeRecord(values))).toEqual(values)
  })
})

describe('sort order', () => {
  it('is NULL, then numbers (integer and real together), then text, then blobs', () => {
    const sorted: SqlValue[] = [null, -3n, 2.5, 3n, 'B', 'a', 'b', new Uint8Array([0])]
    const shuffled = [...sorted].reverse()
    expect(shuffled.sort(compareValues)).toEqual(sorted)
  })

  it('compares text by its bytes (BINARY collation)', () => {
    expect(compareValues('Z', 'a')).toBeLessThan(0)
    expect(compareValues('é', 'z')).toBeGreaterThan(0)
  })
})
