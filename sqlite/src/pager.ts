/**
 * The pager: the database as an array of fixed-size pages, with atomic commit.
 *
 * Above the pager, the B-tree asks for page N, reads it, changes it. The
 * pager caches pages, and makes a group of changes all-or-nothing even if
 * the power fails halfway, with a rollback journal:
 *
 *   during the transaction   before a page is first changed, its ORIGINAL
 *                            content is appended to  db-journal
 *   commit                   1. journal header gets the record count; sync the journal
 *                            2. write the changed pages into the db file; sync it
 *                            3. delete the journal          ◄── the commit point
 *   on open                  a journal left behind ("hot") means a commit was
 *                            interrupted after step 1: copy its pages back
 *                            into the db file, then delete it
 *
 * Before the journal is synced the db file is untouched, so a crash leaves
 * the old state. After it is synced, the journal can always restore the
 * old state. Once it is deleted, the new state is the database. There is
 * no moment in between where the file is neither.
 *
 * The journal and the database header are in the real formats
 * (pager.c), so the real SQLite can roll back a journal left by this model.
 *
 * A statement inside a transaction can fail halfway (a constraint): the
 * statement savepoint keeps in memory the pages as they were when the
 * statement started, to undo just that statement.
 *
 * Left out: locks, WAL mode, spilling dirty pages to disk before commit
 * (here the whole transaction must fit in memory), the super-journal for
 * multi-database commits, mmap.
 */
import type { Vfs, VfsFile } from './os/vfs.ts'

const JOURNAL_MAGIC = [0xd9, 0xd5, 0x05, 0xf9, 0x20, 0xa1, 0x63, 0xd7]
const SECTOR_SIZE = 512
export const DEFAULT_PAGE_SIZE = 4096
/** Written in the header's "SQLite version number" field. */
const SQLITE_VERSION_NUMBER = 3056000

export function get32(buffer: Uint8Array, offset: number): number {
  return ((buffer[offset]! << 24) | (buffer[offset + 1]! << 16) | (buffer[offset + 2]! << 8) | buffer[offset + 3]!) >>> 0
}

export function put32(buffer: Uint8Array, offset: number, value: number): void {
  buffer[offset] = value >>> 24
  buffer[offset + 1] = value >>> 16
  buffer[offset + 2] = value >>> 8
  buffer[offset + 3] = value
}

export function get16(buffer: Uint8Array, offset: number): number {
  return (buffer[offset]! << 8) | buffer[offset + 1]!
}

export function put16(buffer: Uint8Array, offset: number, value: number): void {
  buffer[offset] = value >>> 8
  buffer[offset + 1] = value
}

export class Pager {
  pageSize = DEFAULT_PAGE_SIZE
  /** Pages in the database, including any added by the current transaction. */
  dbSize = 0
  private readonly cache = new Map<number, Uint8Array>()
  private readonly dirty = new Set<number>()
  /** Pages whose original content is already in the journal. */
  private readonly journaled = new Set<number>()
  private journal: VfsFile | null = null
  private journalRecords = 0
  private journalOffset = 0
  private nonce = 0
  private origDbSize = 0
  private changeCounter = -1
  state: 'none' | 'read' | 'write' = 'none'
  private statement: { pages: Map<number, Uint8Array | null>; dbSize: number } | null = null
  private readonly file: VfsFile
  private readonly vfs: Vfs
  readonly filename: string

  constructor(vfs: Vfs, filename: string) {
    this.vfs = vfs
    this.filename = filename
    // A journal left by a crashed commit: undo it before anything reads the file.
    if (vfs.exists(this.journalName)) Pager.playbackHotJournal(vfs, filename, this.journalName)
    this.file = vfs.open(filename)
  }

  get journalName(): string {
    return this.filename + '-journal'
  }

  /** Bytes per page available to the B-tree (the page minus the reserved bytes at its end). */
  get usableSize(): number {
    return this.pageSize - (this.dbSize > 0 ? this.get(1)[20]! : 0)
  }

  /**
   * Starts a read transaction. If the file changed since we cached it (the
   * change counter in the header moved: another connection committed), the
   * cache is stale and is dropped.
   */
  beginRead(): void {
    if (this.state !== 'none') return
    const fileSize = this.file.size()
    if (fileSize >= 100) {
      const header = this.file.read(0, 100)
      const counter = get32(header, 24)
      if (counter !== this.changeCounter) {
        this.cache.clear()
        this.changeCounter = counter
      }
      const raw = get16(header, 16)
      this.pageSize = raw === 1 ? 65536 : raw
      // The size field is trusted only if written by the same commit as the counter.
      this.dbSize = get32(header, 92) === counter ? get32(header, 28) : Math.floor(fileSize / this.pageSize)
    } else {
      this.cache.clear()
      this.dbSize = 0
    }
    this.state = 'read'
  }

  endRead(): void {
    if (this.state === 'read') this.state = 'none'
  }

  beginWrite(): void {
    this.beginRead()
    if (this.state === 'write') return
    this.state = 'write'
    this.origDbSize = this.dbSize
    this.nonce = (Math.random() * 0xffffffff) >>> 0
    this.journalRecords = 0
    this.journalOffset = SECTOR_SIZE
    this.journal = this.vfs.open(this.journalName)
    this.journal.write(0, this.journalHeader(0)) // record count 0: nothing to play back yet
  }

  get(pgno: number): Uint8Array {
    let page = this.cache.get(pgno)
    if (page === undefined) {
      page = this.file.read((pgno - 1) * this.pageSize, this.pageSize)
      this.cache.set(pgno, page)
    }
    return page
  }

  /** The page, ready to be changed: journaled first if this is its first change. */
  write(pgno: number): Uint8Array {
    if (this.state !== 'write') throw new Error('pager: write outside a write transaction')
    const page = this.get(pgno)
    if (!this.journaled.has(pgno) && pgno <= this.origDbSize) {
      this.appendToJournal(pgno, page)
      this.journaled.add(pgno)
    }
    if (this.statement !== null && !this.statement.pages.has(pgno)) {
      this.statement.pages.set(pgno, page.slice())
    }
    this.dirty.add(pgno)
    return page
  }

  /** A new page at the end of the file. (The freelist is the B-tree's business.) */
  allocate(): number {
    const pgno = ++this.dbSize
    this.cache.set(pgno, new Uint8Array(this.pageSize))
    if (this.statement !== null) this.statement.pages.set(pgno, null)
    this.dirty.add(pgno)
    return pgno
  }

  private appendToJournal(pgno: number, data: Uint8Array): void {
    const record = new Uint8Array(4 + this.pageSize + 4)
    put32(record, 0, pgno)
    record.set(data, 4)
    put32(record, 4 + this.pageSize, this.checksum(data))
    this.journal!.write(this.journalOffset, record)
    this.journalOffset += record.length
    this.journalRecords++
  }

  /** Samples every 200th byte: cheap, and catches a record torn by a crash. */
  private checksum(data: Uint8Array): number {
    let sum = this.nonce
    for (let i = this.pageSize - 200; i > 0; i -= 200) sum = (sum + data[i]!) >>> 0
    return sum
  }

  private journalHeader(nRec: number): Uint8Array {
    const header = new Uint8Array(SECTOR_SIZE)
    header.set(JOURNAL_MAGIC, 0)
    put32(header, 8, nRec)
    put32(header, 12, this.nonce)
    put32(header, 16, this.origDbSize)
    put32(header, 20, SECTOR_SIZE)
    put32(header, 24, this.pageSize)
    return header
  }

  beginStatement(): void {
    if (this.state === 'write') this.statement = { pages: new Map(), dbSize: this.dbSize }
  }

  releaseStatement(): void {
    this.statement = null
  }

  /** Undoes the changes of the current statement only. */
  rollbackStatement(): void {
    if (this.statement === null) return
    for (const [pgno, original] of this.statement.pages) {
      if (original === null) {
        this.cache.delete(pgno)
        this.dirty.delete(pgno)
      } else {
        this.cache.set(pgno, original)
      }
    }
    this.dbSize = this.statement.dbSize
    this.statement = null
  }

  commit(): void {
    if (this.state !== 'write') {
      this.endRead()
      return
    }
    if (this.dirty.size > 0) {
      // The header changes with every commit: a new change counter tells other
      // connections their cache is stale.
      const page1 = this.write(1)
      this.changeCounter = (get32(page1, 24) + 1) >>> 0
      put32(page1, 24, this.changeCounter)
      put32(page1, 28, this.dbSize)
      put32(page1, 92, this.changeCounter)
      put32(page1, 96, SQLITE_VERSION_NUMBER)

      // 1. The journal is complete and durable.
      this.journal!.write(0, this.journalHeader(this.journalRecords))
      this.journal!.sync()
      // 2. The database file gets the new pages.
      for (const pgno of [...this.dirty].sort((a, b) => a - b)) {
        this.file.write((pgno - 1) * this.pageSize, this.cache.get(pgno)!)
      }
      if (this.file.size() > this.dbSize * this.pageSize) this.file.truncate(this.dbSize * this.pageSize)
      this.file.sync()
    }
    // 3. The commit point.
    this.closeJournal()
  }

  rollback(): void {
    if (this.state === 'write') {
      // The db file was not touched: forgetting the changed pages is enough.
      for (const pgno of this.dirty) this.cache.delete(pgno)
      this.dbSize = this.origDbSize
      this.closeJournal()
    }
    this.state = 'none'
  }

  private closeJournal(): void {
    this.journal?.close()
    this.journal = null
    this.vfs.delete(this.journalName)
    this.dirty.clear()
    this.journaled.clear()
    this.statement = null
    this.state = 'none'
  }

  close(): void {
    if (this.state === 'write') this.rollback()
    this.file.close()
  }

  /** Copies the original pages back. Stops at the first torn record (bad checksum). */
  static playbackHotJournal(vfs: Vfs, filename: string, journalName: string): void {
    const journal = vfs.open(journalName)
    const size = journal.size()
    const header = journal.read(0, 28)
    const valid = size >= 28 && JOURNAL_MAGIC.every((byte, i) => header[i] === byte)
    if (valid) {
      const nRec = get32(header, 8)
      const nonce = get32(header, 12)
      const origDbSize = get32(header, 16)
      const sectorSize = get32(header, 20)
      const pageSize = get32(header, 24)
      const db = vfs.open(filename)
      let offset = sectorSize
      for (let i = 0; i < nRec && offset + pageSize + 8 <= size; i++) {
        const record = journal.read(offset, 4 + pageSize + 4)
        const pgno = get32(record, 0)
        const data = record.subarray(4, 4 + pageSize)
        let sum = nonce
        for (let j = pageSize - 200; j > 0; j -= 200) sum = (sum + data[j]!) >>> 0
        if (sum !== get32(record, 4 + pageSize)) break
        db.write((pgno - 1) * pageSize, data)
        offset += record.length
      }
      if (nRec > 0) {
        db.truncate(origDbSize * pageSize)
        db.sync()
      }
      db.close()
    }
    journal.close()
    vfs.delete(journalName)
  }
}
