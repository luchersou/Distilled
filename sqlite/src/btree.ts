/**
 * B-trees: every table and every index is one, inside the database file.
 *
 *   table b-tree (a B+tree keyed by rowid)       index b-tree (a B-tree keyed by the record)
 *
 *          [ 3 | 7 ]  interior: rowid keys            [ ('bo',4) ]  interior: real entries
 *         /    |    \                                /            \
 *   [1 2 3] [5 6 7] [8 9]  leaves: rowid + row   [('al',2) ('ann',9)] [('cy',1) ('di',3)]
 *
 * A table's rows live only in its leaves; interior pages hold copies of
 * rowids to steer the search. An index entry is a record (the indexed
 * columns, then the rowid) and appears exactly once, in a leaf or an
 * interior page; an in-order walk visits interior entries between their
 * children.
 *
 * A page (btreeInt.h): a header (type, cell count, where the cell content
 * starts, and the right-most child for interior pages), an array of 2-byte
 * cell offsets in key order, free space, and the cells packed at the end
 * of the page. Page 1 starts with the 100-byte database header and holds
 * the root of `sqlite_schema`. A payload too big for one page spills into
 * a chain of overflow pages.
 *
 * This model reads a page into a node (a list of cells), changes the node,
 * and writes the whole page back compactly. The original edits pages in
 * place and manages freeblocks inside them.
 *
 * Inserting into a full page splits it into as many pages as needed and
 * adds dividers to the parent, which may split in turn; a full root moves
 * its content to a new child first, so the tree grows at the top and every
 * leaf stays at the same depth. Deleting the last cell of a page removes it
 * (merging what must survive into a sibling). The original's balance()
 * also redistributes cells among three siblings to keep pages full; here
 * pages may stay half empty.
 *
 * Unused pages go on the freelist (trunk pages listing free pages), and
 * are reused before the file grows.
 */
import { get16, get32, put16, put32, type Pager } from './pager.ts'
import { compareKeys, decodeRecord, getVarint, getVarint32, putVarint, type SqlValue } from './record.ts'

// Page types (the first byte of the page header).
export const INTERIOR_INDEX = 2
export const INTERIOR_TABLE = 5
export const LEAF_INDEX = 10
export const LEAF_TABLE = 13

const isLeaf = (type: number) => type === LEAF_INDEX || type === LEAF_TABLE
const isTable = (type: number) => type === LEAF_TABLE || type === INTERIOR_TABLE
const headerSize = (type: number) => (isLeaf(type) ? 8 : 12)

export interface Cell {
  /** The cell's bytes, exactly as stored in the page. */
  raw: Uint8Array
  /** Interior pages: the child holding keys up to this cell's key. */
  left: number
  /** Table pages: the rowid. */
  rowid: bigint
  payloadSize: number
  /** Where the payload starts in `raw`, and how much of it is local. */
  payloadOffset: number
  localSize: number
  /** First overflow page, or 0. */
  overflow: number
}

export interface BtNode {
  pgno: number
  /** 100 on page 1 (after the database header), 0 elsewhere. */
  hdrOffset: number
  type: number
  cells: Cell[]
  /** Interior pages: the child holding keys greater than every cell's key. */
  rightChild: number
  dirty?: boolean
}

interface Frame {
  node: BtNode
  /** Which child we went down into: 0..cells.length (cells.length = the right child). */
  idx: number
}

function childAt(node: BtNode, i: number): number {
  return i < node.cells.length ? node.cells[i]!.left : node.rightChild
}

export class Btree {
  private readonly nodes = new WeakMap<Uint8Array, BtNode>()
  /** Bumped by every change: a cursor positioned before it is stale. */
  generation = 0

  readonly pager: Pager

  constructor(pager: Pager) {
    this.pager = pager
  }

  private get usable(): number {
    return this.pager.usableSize
  }

  // ─── The database header and the freelist ──────────────────────────────

  /** A new, empty database: page 1 with the header and an empty sqlite_schema. */
  initialize(): void {
    if (this.pager.dbSize > 0) return
    const pgno = this.pager.allocate()
    const page = this.pager.write(pgno)
    page.set(new TextEncoder().encode('SQLite format 3\0'), 0)
    put16(page, 16, this.pager.pageSize === 65536 ? 1 : this.pager.pageSize)
    page[18] = 1 // file format write version: legacy (rollback journal)
    page[19] = 1 // read version
    page[20] = 0 // reserved bytes at the end of each page
    page[21] = 64 // max embedded payload fraction (fixed)
    page[22] = 32 // min embedded payload fraction
    page[23] = 32 // leaf payload fraction
    put32(page, 44, 4) // schema format 4: booleans as serial types 8 and 9
    put32(page, 56, 1) // text encoding: UTF-8
    this.writeNode({ pgno, hdrOffset: 100, type: LEAF_TABLE, cells: [], rightChild: 0 })
  }

  getSchemaCookie(): number {
    return this.pager.dbSize === 0 ? 0 : get32(this.pager.get(1), 40)
  }

  setSchemaCookie(value: number): void {
    put32(this.pager.write(1), 40, value)
  }

  allocatePage(): number {
    const header = this.pager.get(1)
    const trunk = get32(header, 32)
    if (trunk === 0) return this.pager.allocate()
    const page1 = this.pager.write(1)
    put32(page1, 36, get32(page1, 36) - 1)
    const trunkPage = this.pager.get(trunk)
    const leafCount = get32(trunkPage, 4)
    if (leafCount > 0) {
      // Take the last free page listed in the trunk.
      const writable = this.pager.write(trunk)
      const pgno = get32(writable, 8 + (leafCount - 1) * 4)
      put32(writable, 4, leafCount - 1)
      this.pager.write(pgno).fill(0)
      return pgno
    }
    // An empty trunk: reuse the trunk page itself.
    put32(page1, 32, get32(trunkPage, 0))
    this.pager.write(trunk).fill(0)
    return trunk
  }

  freePage(pgno: number): void {
    const page1 = this.pager.write(1)
    put32(page1, 36, get32(page1, 36) + 1)
    const trunk = get32(page1, 32)
    if (trunk !== 0) {
      const trunkPage = this.pager.get(trunk)
      const leafCount = get32(trunkPage, 4)
      if (leafCount < this.usable / 4 - 8) {
        const writable = this.pager.write(trunk)
        put32(writable, 8 + leafCount * 4, pgno)
        put32(writable, 4, leafCount + 1)
        return
      }
    }
    // The page becomes a new trunk at the head of the list.
    const page = this.pager.write(pgno)
    page.fill(0)
    put32(page, 0, trunk)
    put32(page1, 32, pgno)
  }

  // ─── Pages ↔ nodes ─────────────────────────────────────────────────────

  /** X: the most a cell keeps in the page; M: the least, once it overflows. */
  private localSize(payloadSize: number, type: number): number {
    const U = this.usable
    const maxLocal = type === LEAF_TABLE ? U - 35 : Math.floor(((U - 12) * 64) / 255) - 23
    if (payloadSize <= maxLocal) return payloadSize
    const minLocal = Math.floor(((U - 12) * 32) / 255) - 23
    const k = minLocal + ((payloadSize - minLocal) % (U - 4))
    return k <= maxLocal ? k : minLocal
  }

  /** Parses a cell starting at `offset` of `bytes` (a page, or a cell's own raw bytes). */
  private parseCell(bytes: Uint8Array, offset: number, type: number): Cell {
    let p = offset
    let left = 0
    if (!isLeaf(type)) {
      left = get32(bytes, p)
      p += 4
    }
    if (type === INTERIOR_TABLE) {
      const [rowid, n] = getVarint(bytes, p)
      return { raw: bytes.slice(offset, p + n), left, rowid, payloadSize: 0, payloadOffset: 0, localSize: 0, overflow: 0 }
    }
    const [payloadSize, n1] = getVarint32(bytes, p)
    p += n1
    let rowid = 0n
    if (type === LEAF_TABLE) {
      const [r, n2] = getVarint(bytes, p)
      rowid = r
      p += n2
    }
    const localSize = this.localSize(payloadSize, type)
    const end = p + localSize + (localSize < payloadSize ? 4 : 0)
    const overflow = localSize < payloadSize ? get32(bytes, p + localSize) : 0
    return { raw: bytes.slice(offset, end), left, rowid, payloadSize, payloadOffset: p - offset, localSize, overflow }
  }

  load(pgno: number): BtNode {
    const page = this.pager.get(pgno)
    const cached = this.nodes.get(page)
    if (cached !== undefined) return { ...cached, cells: [...cached.cells], dirty: false }
    const hdrOffset = pgno === 1 ? 100 : 0
    const type = page[hdrOffset]!
    if (type !== INTERIOR_INDEX && type !== INTERIOR_TABLE && type !== LEAF_INDEX && type !== LEAF_TABLE) {
      throw new Error(`database disk image is malformed (page ${pgno} has type ${type})`)
    }
    const count = get16(page, hdrOffset + 3)
    const pointers = hdrOffset + headerSize(type)
    const cells: Cell[] = []
    for (let i = 0; i < count; i++) cells.push(this.parseCell(page, get16(page, pointers + 2 * i), type))
    const node: BtNode = { pgno, hdrOffset, type, cells, rightChild: isLeaf(type) ? 0 : get32(page, hdrOffset + 8) }
    this.nodes.set(page, node)
    return { ...node, cells: [...cells], dirty: false }
  }

  private fits(node: BtNode): boolean {
    let size = node.hdrOffset + headerSize(node.type) + 2 * node.cells.length
    for (const cell of node.cells) size += cell.raw.length
    return size <= this.usable
  }

  /** Writes the node compactly: pointer array after the header, cells packed at the end. */
  private writeNode(node: BtNode): void {
    const page = this.pager.write(node.pgno)
    page.fill(0, node.hdrOffset)
    const header = node.hdrOffset
    page[header] = node.type
    put16(page, header + 3, node.cells.length)
    let content = this.usable
    const pointers = header + headerSize(node.type)
    node.cells.forEach((cell, i) => {
      content -= cell.raw.length
      page.set(cell.raw, content)
      put16(page, pointers + 2 * i, content)
    })
    put16(page, header + 5, content === 65536 ? 0 : content)
    if (!isLeaf(node.type)) put32(page, header + 8, node.rightChild)
    this.nodes.set(page, { ...node, cells: [...node.cells], dirty: false })
    this.generation++
  }

  // ─── Cells ─────────────────────────────────────────────────────────────

  /** The local part of the payload, then the rest in a chain of overflow pages. */
  private buildCell(type: number, payload: Uint8Array, rowid = 0n, left = 0): Cell {
    const localSize = this.localSize(payload.length, type)
    const prefix: number[] = []
    if (!isLeaf(type)) prefix.push(left >>> 24, (left >>> 16) & 255, (left >>> 8) & 255, left & 255)
    prefix.push(...putVarint(payload.length))
    if (type === LEAF_TABLE) prefix.push(...putVarint(rowid))
    const overflowed = localSize < payload.length
    const raw = new Uint8Array(prefix.length + localSize + (overflowed ? 4 : 0))
    raw.set(prefix)
    raw.set(payload.subarray(0, localSize), prefix.length)
    if (overflowed) put32(raw, prefix.length + localSize, this.writeOverflow(payload.subarray(localSize)))
    return this.parseCell(raw, 0, type)
  }

  private writeOverflow(rest: Uint8Array): number {
    const chunk = this.usable - 4
    const pages: number[] = []
    for (let offset = 0; offset < rest.length; offset += chunk) pages.push(this.allocatePage())
    pages.forEach((pgno, i) => {
      const page = this.pager.write(pgno)
      page.fill(0)
      put32(page, 0, pages[i + 1] ?? 0)
      page.set(rest.subarray(i * chunk, (i + 1) * chunk), 4)
    })
    return pages[0]!
  }

  private freeOverflow(cell: Cell): void {
    for (let pgno = cell.overflow; pgno !== 0; ) {
      const next = get32(this.pager.get(pgno), 0)
      this.freePage(pgno)
      pgno = next
    }
  }

  /** The whole payload: the local part and the overflow chain. */
  payload(cell: Cell): Uint8Array {
    const local = cell.raw.subarray(cell.payloadOffset, cell.payloadOffset + cell.localSize)
    if (cell.overflow === 0) return local
    const out = new Uint8Array(cell.payloadSize)
    out.set(local)
    let offset = local.length
    for (let pgno = cell.overflow; pgno !== 0 && offset < cell.payloadSize; ) {
      const page = this.pager.get(pgno)
      const n = Math.min(this.usable - 4, cell.payloadSize - offset)
      out.set(page.subarray(4, 4 + n), offset)
      offset += n
      pgno = get32(page, 0)
    }
    return out
  }

  private keyOf(cell: Cell): SqlValue[] {
    return decodeRecord(this.payload(cell))
  }

  /** The same index entry, as an interior cell pointing at `left`. */
  private asInterior(cell: Cell, left: number, fromType: number): Cell {
    const body = isLeaf(fromType) ? cell.raw : cell.raw.subarray(4)
    const raw = new Uint8Array(4 + body.length)
    put32(raw, 0, left)
    raw.set(body, 4)
    return this.parseCell(raw, 0, INTERIOR_INDEX)
  }

  private asLeaf(cell: Cell): Cell {
    return this.parseCell(cell.raw.slice(4), 0, LEAF_INDEX)
  }

  private tableDivider(left: number, rowid: bigint): Cell {
    const raw = new Uint8Array([0, 0, 0, 0, ...putVarint(rowid)])
    put32(raw, 0, left)
    return this.parseCell(raw, 0, INTERIOR_TABLE)
  }

  // ─── Trees ─────────────────────────────────────────────────────────────

  createTree(kind: 'table' | 'index'): number {
    const pgno = this.allocatePage()
    this.writeNode({ pgno, hdrOffset: 0, type: kind === 'table' ? LEAF_TABLE : LEAF_INDEX, cells: [], rightChild: 0 })
    return pgno
  }

  /** Frees every page of a tree, its overflow pages included. */
  dropTree(root: number): void {
    const node = this.load(root)
    for (const cell of node.cells) {
      if (!isLeaf(node.type)) this.dropTree(cell.left)
      this.freeOverflow(cell)
    }
    if (!isLeaf(node.type)) this.dropTree(node.rightChild)
    this.freePage(root)
    this.generation++
  }

  /** Walks down to the leaf where `rowid` is or would be. */
  private tablePath(root: number, rowid: bigint): { path: Frame[]; leaf: BtNode; index: number } {
    const path: Frame[] = []
    let node = this.load(root)
    while (!isLeaf(node.type)) {
      let i = 0
      while (i < node.cells.length && node.cells[i]!.rowid < rowid) i++
      path.push({ node, idx: i })
      node = this.load(childAt(node, i))
    }
    let index = 0
    while (index < node.cells.length && node.cells[index]!.rowid < rowid) index++
    return { path, leaf: node, index }
  }

  /** Inserts a row, or replaces the row with the same rowid. */
  insert(root: number, rowid: bigint, record: Uint8Array): void {
    const { path, leaf, index } = this.tablePath(root, rowid)
    const cell = this.buildCell(LEAF_TABLE, record, rowid)
    const existing = leaf.cells[index]
    if (existing !== undefined && existing.rowid === rowid) {
      this.freeOverflow(existing)
      leaf.cells[index] = cell
    } else {
      leaf.cells.splice(index, 0, cell)
    }
    leaf.dirty = true
    this.balance(path, leaf)
  }

  delete(root: number, rowid: bigint): boolean {
    const { path, leaf, index } = this.tablePath(root, rowid)
    const cell = leaf.cells[index]
    if (cell === undefined || cell.rowid !== rowid) return false
    this.freeOverflow(cell)
    leaf.cells.splice(index, 1)
    leaf.dirty = true
    this.balance(path, leaf)
    return true
  }

  /** The largest rowid, or 0 for an empty table: the next rowid is this plus one. */
  maxRowid(root: number): bigint {
    let node = this.load(root)
    while (!isLeaf(node.type)) node = this.load(node.rightChild)
    return node.cells.at(-1)?.rowid ?? 0n
  }

  indexInsert(root: number, record: Uint8Array): void {
    const key = decodeRecord(record)
    const path: Frame[] = []
    let node = this.load(root)
    for (;;) {
      let i = 0
      while (i < node.cells.length && compareKeys(this.keyOf(node.cells[i]!), key) < 0) i++
      if (isLeaf(node.type)) {
        node.cells.splice(i, 0, this.buildCell(LEAF_INDEX, record))
        node.dirty = true
        break
      }
      path.push({ node, idx: i })
      node = this.load(childAt(node, i))
    }
    this.balance(path, node)
  }

  /** Deletes the entry whose key equals `key` (all its columns, rowid included). */
  indexDelete(root: number, key: SqlValue[]): boolean {
    const path: Frame[] = []
    let node = this.load(root)
    for (;;) {
      let i = 0
      let c = -1
      while (i < node.cells.length && (c = compareKeys(this.keyOf(node.cells[i]!), key)) < 0) i++
      const found = i < node.cells.length && c === 0
      if (found && isLeaf(node.type)) {
        this.freeOverflow(node.cells[i]!)
        node.cells.splice(i, 1)
        node.dirty = true
        this.balance(path, node)
        return true
      }
      if (found) {
        // An interior entry: replace it with its predecessor, the largest
        // entry of its left subtree (always in a leaf), and delete that one.
        const target = node
        const removed = target.cells[i]!
        path.push({ node: target, idx: i })
        let leaf = this.load(removed.left)
        while (!isLeaf(leaf.type)) {
          path.push({ node: leaf, idx: leaf.cells.length })
          leaf = this.load(leaf.rightChild)
        }
        const predecessor = leaf.cells.pop()!
        target.cells[i] = this.asInterior(predecessor, removed.left, LEAF_INDEX)
        target.dirty = true
        this.freeOverflow(removed)
        leaf.dirty = true
        this.balance(path, leaf)
        return true
      }
      if (isLeaf(node.type)) return false
      path.push({ node, idx: i })
      node = this.load(childAt(node, i))
    }
  }

  /**
   * Restores the page rules from `node` up to the root: splits pages that
   * overflow, removes pages left empty, writes what changed.
   */
  private balance(path: Frame[], start: BtNode): void {
    let node = start
    path = [...path]
    for (;;) {
      const parentFrame = path.at(-1)

      if (!this.fits(node)) {
        if (parentFrame === undefined) {
          // The root overflows. Its page number must not change (the schema
          // points at it), so its content moves to a new child, and the
          // root becomes an interior page above it: the tree gets taller.
          const child: BtNode = { ...node, pgno: this.allocatePage(), hdrOffset: 0, dirty: true }
          const interiorType = isTable(node.type) ? INTERIOR_TABLE : INTERIOR_INDEX
          const root: BtNode = { pgno: node.pgno, hdrOffset: node.hdrOffset, type: interiorType, cells: [], rightChild: child.pgno, dirty: true }
          path = [{ node: root, idx: 0 }]
          node = child
          continue
        }
        this.split(node, parentFrame)
        node = parentFrame.node
        path.pop()
        continue
      }

      if (node.cells.length === 0 && parentFrame !== undefined) {
        const next = this.removeEmpty(node, parentFrame)
        if (next !== null) {
          node = next // the sibling that took over: check it in turn
          continue
        }
        node = parentFrame.node
        path.pop()
        continue
      }

      if (node.cells.length === 0 && parentFrame === undefined && !isLeaf(node.type)) {
        // A root with only a right child: pull the child up, if it fits.
        const child = this.load(node.rightChild)
        const lifted: BtNode = { ...child, pgno: node.pgno, hdrOffset: node.hdrOffset }
        if (this.fits(lifted)) {
          this.freePage(child.pgno)
          node = { ...lifted, dirty: true }
        }
      }

      if (node.dirty) this.writeNode(node)
      // Up while an ancestor still has changes to write (not only the parent:
      // deleting an interior index entry changes a page higher up).
      if (parentFrame === undefined || !path.some((frame) => frame.node.dirty)) return
      node = parentFrame.node
      path.pop()
    }
  }

  /**
   * Splits an overflowing node into as many pages as needed, filling each
   * in key order. The last group keeps the node's page (the parent's
   * pointer to it stays valid); the others get new pages, and a divider
   * for each is inserted into the parent just before that pointer.
   */
  private split(node: BtNode, parentFrame: Frame): void {
    const capacity = this.usable - headerSize(node.type)
    const promotes = node.type !== LEAF_TABLE // in a B-tree the divider IS an entry; in a B+tree it is a copy
    // As many pages as the cells need, filled evenly (the original
    // balances across up to three siblings; one page split is enough here).
    const total = node.cells.reduce((sum, cell) => sum + cell.raw.length + 2, 0)
    const target = total / Math.ceil(total / capacity)
    const groups: Cell[][] = [[]]
    const promoted: Cell[] = []
    let size = 0
    node.cells.forEach((cell, i) => {
      const need = cell.raw.length + 2
      const isLast = i === node.cells.length - 1
      const full = size + need > capacity || (size + need / 2 > target && !(promotes && isLast))
      if (full && groups.at(-1)!.length > 0) {
        if (promotes) {
          if (!isLast) {
            promoted.push(cell)
            groups.push([])
            size = 0
            return
          }
          promoted.push(groups.at(-1)!.pop()!) // the last cell must not be a divider
        }
        groups.push([])
        size = 0
      }
      groups.at(-1)!.push(cell)
      size += need
    })

    const dividers: Cell[] = []
    groups.forEach((cells, g) => {
      const last = g === groups.length - 1
      const pgno = last ? node.pgno : this.allocatePage()
      // A group of an interior page ends with the left child of the cell promoted after it.
      const rightChild = isLeaf(node.type) ? 0 : last ? node.rightChild : promoted[g]!.left
      this.writeNode({ pgno, hdrOffset: 0, type: node.type, cells, rightChild })
      if (last) return
      if (node.type === LEAF_TABLE) dividers.push(this.tableDivider(pgno, cells.at(-1)!.rowid))
      else if (node.type === INTERIOR_TABLE) dividers.push(this.tableDivider(pgno, promoted[g]!.rowid))
      else dividers.push(this.asInterior(promoted[g]!, pgno, node.type))
    })
    const parent = parentFrame.node
    parent.cells.splice(parentFrame.idx, 0, ...dividers)
    parent.dirty = true
  }

  /**
   * A non-root page lost its last cell. A table leaf just goes. Otherwise
   * the parent's entry for it must survive (an index entry, or the key
   * that separates two subtrees): it moves down into a sibling, together
   * with the empty page's right child. Returns the sibling, to be checked.
   */
  private removeEmpty(node: BtNode, parentFrame: Frame): BtNode | null {
    const parent = parentFrame.node
    const i = parentFrame.idx
    const n = parent.cells.length
    this.freePage(node.pgno)
    parent.dirty = true

    if (n === 0) {
      // Only a root can have no cell (when its child was too big to lift):
      // it takes the empty page's place.
      if (isLeaf(node.type)) Object.assign(parent, { type: node.type, rightChild: 0 })
      else parent.rightChild = node.rightChild
      return null
    }

    if (node.type === LEAF_TABLE) {
      if (i < n) parent.cells.splice(i, 1)
      else parent.rightChild = parent.cells.pop()!.left
      return null
    }

    if (i < n) {
      // Merge into the right sibling: the parent's cell i goes to its front.
      const divider = parent.cells[i]!
      const sibling = this.load(childAt(parent, i + 1))
      sibling.cells.unshift(this.moveDown(divider, node.rightChild, sibling.type))
      parent.cells.splice(i, 1)
      parentFrame.idx = i
      sibling.dirty = true
      return sibling
    }
    // The right child: merge into the left sibling, at its end.
    const divider = parent.cells[n - 1]!
    const sibling = this.load(divider.left)
    sibling.cells.push(this.moveDown(divider, sibling.rightChild, sibling.type))
    if (!isLeaf(sibling.type)) sibling.rightChild = node.rightChild
    parent.rightChild = sibling.pgno
    parent.cells.pop()
    parentFrame.idx = n - 1
    sibling.dirty = true
    return sibling
  }

  /** A parent's divider, as a cell of a child page of type `type`. */
  private moveDown(divider: Cell, left: number, type: number): Cell {
    if (type === LEAF_INDEX) return this.asLeaf(divider)
    if (type === INTERIOR_INDEX) return this.asInterior(divider, left, INTERIOR_INDEX)
    return this.tableDivider(left, divider.rowid)
  }

  cursor(root: number): Cursor {
    return new Cursor(this, root)
  }
}

/**
 * A position in a tree, for reading. Moves in key order; for an index,
 * interior entries are visited between their children.
 */
export class Cursor {
  private stack: Array<{ node: BtNode; idx: number; atCell: boolean }> = []
  eof = true
  private generation = -1

  private readonly btree: Btree
  readonly root: number

  constructor(btree: Btree, root: number) {
    this.btree = btree
    this.root = root
  }

  private check(): void {
    if (this.generation !== this.btree.generation) throw new Error('cursor used after the tree changed')
  }

  private descendLeftmost(pgno: number): void {
    for (;;) {
      const node = this.btree.load(pgno)
      this.stack.push({ node, idx: 0, atCell: isLeaf(node.type) })
      if (isLeaf(node.type)) break
      pgno = childAt(node, 0)
    }
    this.generation = this.btree.generation
    const top = this.stack.at(-1)!
    if (top.node.cells.length === 0) this.ascend()
  }

  /** From a finished child up to the next entry: an index's interior cell, or the next subtree. */
  private ascend(): void {
    this.stack.pop()
    for (;;) {
      const frame = this.stack.at(-1)
      if (frame === undefined) {
        this.eof = true
        return
      }
      const isIndex = !isTable(frame.node.type)
      if (isIndex && frame.idx < frame.node.cells.length) {
        frame.atCell = true
        this.eof = false
        return
      }
      if (frame.idx < frame.node.cells.length) {
        frame.idx++
        this.descendLeftmost(childAt(frame.node, frame.idx))
        return
      }
      this.stack.pop()
    }
  }

  first(): boolean {
    this.stack = []
    this.eof = false
    this.descendLeftmost(this.root)
    return !this.eof
  }

  next(): boolean {
    this.check()
    const frame = this.stack.at(-1)
    if (frame === undefined || this.eof) return false
    if (isLeaf(frame.node.type)) {
      frame.idx++
      if (frame.idx >= frame.node.cells.length) this.ascend()
    } else {
      // An interior index entry was just visited: on to the subtree after it.
      frame.atCell = false
      frame.idx++
      this.descendLeftmost(childAt(frame.node, frame.idx))
    }
    return !this.eof
  }

  /** Positions on `rowid` in a table. Returns whether it exists. */
  seekRowid(rowid: bigint): boolean {
    this.stack = []
    this.eof = true
    let node = this.btree.load(this.root)
    while (!isLeaf(node.type)) {
      let i = 0
      while (i < node.cells.length && node.cells[i]!.rowid < rowid) i++
      this.stack.push({ node, idx: i, atCell: false })
      node = this.btree.load(childAt(node, i))
    }
    let i = 0
    while (i < node.cells.length && node.cells[i]!.rowid < rowid) i++
    this.stack.push({ node, idx: i, atCell: true })
    this.generation = this.btree.generation
    const found = i < node.cells.length && node.cells[i]!.rowid === rowid
    this.eof = !found
    return found
  }

  /**
   * Positions on the first index entry `>= key` (or `> key`), comparing
   * only as many columns as `key` has. Returns false if there is none.
   */
  seekIndex(key: SqlValue[], op: 'GE' | 'GT'): boolean {
    this.stack = []
    this.eof = false
    const satisfies = (cell: Cell) => {
      const c = compareKeys(decodeRecord(this.btree.payload(cell)), key)
      return op === 'GE' ? c >= 0 : c > 0
    }
    let node = this.btree.load(this.root)
    for (;;) {
      let i = 0
      while (i < node.cells.length && !satisfies(node.cells[i]!)) i++
      if (isLeaf(node.type)) {
        this.stack.push({ node, idx: i, atCell: true })
        this.generation = this.btree.generation
        if (i >= node.cells.length) this.ascend()
        return !this.eof
      }
      // Cell i qualifies, but smaller qualifying entries may be in its left child.
      this.stack.push({ node, idx: i, atCell: false })
      node = this.btree.load(childAt(node, i))
    }
  }

  private cell(): Cell {
    this.check()
    const frame = this.stack.at(-1)!
    if (this.eof || !frame.atCell) throw new Error('cursor is not on an entry')
    return frame.node.cells[frame.idx]!
  }

  rowid(): bigint {
    return this.cell().rowid
  }

  /** The table row, or the index entry, as a record. */
  record(): Uint8Array {
    return this.btree.payload(this.cell())
  }
}
