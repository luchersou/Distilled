import { describe, expect, it } from 'vitest'
import { Btree, Cursor, INTERIOR_TABLE, LEAF_TABLE } from '../src/btree.ts'
import { MemoryVfs } from '../src/os/vfs.ts'
import { get32, Pager } from '../src/pager.ts'
import { decodeRecord, encodeRecord } from '../src/record.ts'

function fresh(vfs = new MemoryVfs()) {
  const pager = new Pager(vfs, 'test.db')
  pager.beginWrite()
  const btree = new Btree(pager)
  btree.initialize()
  return { vfs, pager, btree }
}

/** A deterministic shuffle. */
function shuffled<T>(items: T[], seed = 7): T[] {
  const out = [...items]
  for (let i = out.length - 1; i > 0; i--) {
    seed = (seed * 1103515245 + 12345) % 2147483648
    const j = seed % (i + 1)
    ;[out[i], out[j]] = [out[j]!, out[i]!]
  }
  return out
}

function rowids(btree: Btree, root: number): bigint[] {
  const out: bigint[] = []
  const cursor = new Cursor(btree, root)
  for (let ok = cursor.first(); ok; ok = cursor.next()) out.push(cursor.rowid())
  return out
}

/** Every leaf at the same depth, and each page's keys within the bounds its parent sets. */
function checkTable(btree: Btree, pgno: number, low = -Infinity, high = Infinity): number {
  const node = btree.load(pgno)
  for (const cell of node.cells) {
    if (Number(cell.rowid) <= low || Number(cell.rowid) > high) throw new Error(`page ${pgno}: rowid ${cell.rowid} out of (${low}, ${high}]`)
  }
  if (node.type === LEAF_TABLE) return 1
  const depths = node.cells.map((cell, i) => checkTable(btree, cell.left, i === 0 ? low : Number(node.cells[i - 1]!.rowid), Number(cell.rowid)))
  depths.push(checkTable(btree, node.rightChild, node.cells.length > 0 ? Number(node.cells.at(-1)!.rowid) : low, high))
  if (new Set(depths).size !== 1) throw new Error(`page ${pgno}: leaves at different depths`)
  return depths[0]! + 1
}

describe('table b-trees', () => {
  it('keep rows in rowid order whatever the insertion order, growing in height', () => {
    const { btree } = fresh()
    const root = btree.createTree('table')
    const ids = shuffled(Array.from({ length: 3000 }, (_, i) => BigInt(i + 1)))
    for (const id of ids) btree.insert(root, id, encodeRecord([`row ${id}`, id * 2n]))

    expect(rowids(btree, root)).toEqual(Array.from({ length: 3000 }, (_, i) => BigInt(i + 1)))
    expect(btree.load(root).type).toBe(INTERIOR_TABLE) // the root page number stays; the root became interior
    expect(checkTable(btree, root)).toBeGreaterThanOrEqual(2)
    const cursor = new Cursor(btree, root)
    expect(cursor.seekRowid(1234n)).toBe(true)
    expect(decodeRecord(cursor.record())).toEqual(['row 1234', 2468n])
    expect(cursor.seekRowid(5000n)).toBe(false)
  })

  it('replace a row inserted with an existing rowid', () => {
    const { btree } = fresh()
    const root = btree.createTree('table')
    btree.insert(root, 1n, encodeRecord(['old']))
    btree.insert(root, 1n, encodeRecord(['new']))
    const cursor = new Cursor(btree, root)
    cursor.first()
    expect(decodeRecord(cursor.record())).toEqual(['new'])
    expect(cursor.next()).toBe(false)
  })

  it('shrink back to one page when emptied, and reuse freed pages', () => {
    const { btree, pager } = fresh()
    const root = btree.createTree('table')
    const ids = Array.from({ length: 2000 }, (_, i) => BigInt(i + 1))
    for (const id of ids) btree.insert(root, id, encodeRecord(['x'.repeat(100)]))
    const grownTo = pager.dbSize

    for (const [n, id] of shuffled(ids).entries()) {
      expect(btree.delete(root, id)).toBe(true)
      if (n % 400 === 0) checkTable(btree, root)
    }
    expect(rowids(btree, root)).toEqual([])
    expect(btree.load(root).type).toBe(LEAF_TABLE)
    const freePages = get32(pager.get(1), 36) // header: freelist page count
    expect(freePages).toBe(grownTo - 2) // every page but page 1 and the root

    for (const id of ids) btree.insert(root, id, encodeRecord(['x'.repeat(100)]))
    expect(pager.dbSize).toBe(grownTo) // the file did not grow: freed pages were reused
  })

  it('store a large row in overflow pages, and free them with the row', () => {
    const { btree, pager } = fresh()
    const root = btree.createTree('table')
    const big = 'é'.repeat(20000) // 40000 bytes: about ten 4 KiB pages
    btree.insert(root, 1n, encodeRecord([big]))
    expect(pager.dbSize).toBeGreaterThan(10)
    const cursor = new Cursor(btree, root)
    cursor.first()
    expect(decodeRecord(cursor.record())).toEqual([big])
    // Only the first part of the payload is on the leaf; the rest is a chain.
    expect(btree.load(root).cells[0]!.overflow).not.toBe(0)

    btree.delete(root, 1n)
    expect(get32(pager.get(1), 36)).toBe(pager.dbSize - 2)
  })

  it('refuse a cursor that outlived a change to the tree', () => {
    const { btree } = fresh()
    const root = btree.createTree('table')
    btree.insert(root, 1n, encodeRecord([1n]))
    const cursor = new Cursor(btree, root)
    cursor.first()
    btree.insert(root, 2n, encodeRecord([2n]))
    expect(() => cursor.next()).toThrow('cursor used after the tree changed')
  })
})

describe('index b-trees', () => {
  it('keep entries sorted, interior entries included, and seek by key prefix', () => {
    const { btree } = fresh()
    const root = btree.createTree('index')
    const keys = shuffled(Array.from({ length: 3000 }, (_, i) => [BigInt(i % 50), `name ${i}`.padEnd(40, '.'), BigInt(i)] as const))
    for (const key of keys) btree.indexInsert(root, encodeRecord([...key]))

    const seen: unknown[][] = []
    const cursor = new Cursor(btree, root)
    for (let ok = cursor.first(); ok; ok = cursor.next()) seen.push(decodeRecord(cursor.record()))
    expect(seen.length).toBe(3000)
    const sorted = [...keys].map((k) => [...k]).sort((a, b) => (a[0]! < b[0]! ? -1 : a[0]! > b[0]! ? 1 : a[1]! < b[1]! ? -1 : a[1]! > b[1]! ? 1 : 0))
    expect(seen).toEqual(sorted)

    expect(cursor.seekIndex([17n], 'GE')).toBe(true)
    expect(decodeRecord(cursor.record())[0]).toBe(17n)
    expect(cursor.seekIndex([17n], 'GT')).toBe(true)
    expect(decodeRecord(cursor.record())[0]).toBe(18n)
    expect(cursor.seekIndex([99n], 'GE')).toBe(false)
  })

  it('delete entries, interior ones included', () => {
    const { btree } = fresh()
    const root = btree.createTree('index')
    const keys = Array.from({ length: 2000 }, (_, i) => [BigInt(i % 70), BigInt(i)])
    for (const key of keys) btree.indexInsert(root, encodeRecord(key))
    for (const key of shuffled(keys).slice(0, 1500)) expect(btree.indexDelete(root, key)).toBe(true)
    expect(btree.indexDelete(root, [1000n, 1n])).toBe(false)

    let count = 0
    let previous: bigint[] | null = null
    const cursor = new Cursor(btree, root)
    for (let ok = cursor.first(); ok; ok = cursor.next()) {
      const key = decodeRecord(cursor.record()) as bigint[]
      if (previous !== null) expect(previous[0]! < key[0]! || (previous[0] === key[0] && previous[1]! < key[1]!)).toBe(true)
      previous = key
      count++
    }
    expect(count).toBe(500)
  })
})

describe('persistence', () => {
  it('pages written by a commit are read back by a new pager', () => {
    const { vfs, pager, btree } = fresh()
    const root = btree.createTree('table')
    for (let i = 1n; i <= 500n; i++) btree.insert(root, i, encodeRecord([i * i]))
    pager.commit()

    const reopened = new Pager(vfs, 'test.db')
    reopened.beginRead()
    const again = new Btree(reopened)
    expect(rowids(again, root).length).toBe(500)
    const cursor = new Cursor(again, root)
    cursor.seekRowid(300n)
    expect(decodeRecord(cursor.record())).toEqual([90000n])
  })
})
