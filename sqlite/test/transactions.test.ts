import { describe, expect, it } from 'vitest'
import { Database, MemoryVfs, PowerFailure } from '../src/index.ts'

const rows = (db: Database, sql = 'SELECT * FROM t') => db.prepare(sql).all()

describe('transactions', () => {
  it('BEGIN ... ROLLBACK undoes everything, schema included', () => {
    const db = Database.open('test.db', { vfs: new MemoryVfs() })
    db.exec('CREATE TABLE t(v); INSERT INTO t VALUES (1)')
    db.exec('BEGIN')
    db.exec('INSERT INTO t VALUES (2); CREATE TABLE u(x); INSERT INTO u VALUES (1)')
    expect(rows(db)).toEqual([{ v: 1 }, { v: 2 }])
    db.exec('ROLLBACK')
    expect(rows(db)).toEqual([{ v: 1 }])
    expect(() => db.prepare('SELECT * FROM u')).toThrow('no such table: u')
  })

  it('BEGIN ... COMMIT is durable', () => {
    const vfs = new MemoryVfs()
    const db = Database.open('test.db', { vfs })
    db.exec('CREATE TABLE t(v)')
    db.exec('BEGIN')
    for (let i = 0; i < 100; i++) db.prepare('INSERT INTO t VALUES (?)').run(i)
    expect(vfs.exists('test.db-journal')).toBe(true) // the journal lives while the transaction does
    db.exec('COMMIT')
    expect(vfs.exists('test.db-journal')).toBe(false)
    db.close()
    expect(rows(Database.open('test.db', { vfs }), 'SELECT count(*) AS n FROM t')).toEqual([{ n: 100 }])
  })

  it('inside a transaction, a failing statement undoes only itself', () => {
    const db = Database.open('test.db', { vfs: new MemoryVfs() })
    db.exec('CREATE TABLE t(id INTEGER PRIMARY KEY)')
    db.exec('BEGIN')
    db.exec('INSERT INTO t VALUES (1)')
    expect(() => db.exec('INSERT INTO t VALUES (2), (3), (1)')).toThrow('UNIQUE constraint failed: t.id')
    expect(db.inTransaction).toBe(true)
    db.exec('INSERT INTO t VALUES (4)')
    db.exec('COMMIT')
    expect(rows(db)).toEqual([{ id: 1 }, { id: 4 }])
  })

  it('rejects nested BEGIN and COMMIT without BEGIN', () => {
    const db = Database.open('test.db', { vfs: new MemoryVfs() })
    expect(() => db.exec('COMMIT')).toThrow('no transaction is active')
    db.exec('BEGIN')
    expect(() => db.exec('BEGIN')).toThrow('cannot start a transaction within a transaction')
  })

  it('a second connection sees committed data and schema changes', () => {
    const vfs = new MemoryVfs()
    const a = Database.open('test.db', { vfs })
    const b = Database.open('test.db', { vfs })
    a.exec('CREATE TABLE t(v); INSERT INTO t VALUES (1)')
    expect(rows(b)).toEqual([{ v: 1 }]) // b reloads the schema: the cookie moved
    const query = b.prepare('SELECT v FROM t WHERE v > 0')
    a.exec('CREATE INDEX t_v ON t(v); INSERT INTO t VALUES (2)')
    expect(query.all()).toEqual([{ v: 1 }, { v: 2 }]) // compiled before the index: compiled again
  })
})

describe('crash recovery', () => {
  /** A database with committed data, as files on a fresh simulated disk. */
  function committed(): Map<string, Uint8Array> {
    const vfs = new MemoryVfs()
    const db = Database.open('test.db', { vfs })
    db.exec('CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT); CREATE INDEX t_v ON t(v)')
    for (let i = 1; i <= 200; i++) db.prepare('INSERT INTO t(v) VALUES (?)').run('before'.repeat(i % 20) + i)
    db.close()
    return new Map([...vfs.files].map(([name, data]) => [name, data.slice()]))
  }

  /** A transaction that touches many pages: updates, deletes, inserts with overflow. */
  function transaction(db: Database): void {
    db.exec('BEGIN')
    db.exec("UPDATE t SET v = 'after' || id WHERE id % 3 = 0")
    db.exec('DELETE FROM t WHERE id % 5 = 0')
    for (let i = 0; i < 3; i++) db.prepare('INSERT INTO t(v) VALUES (?)').run('big'.repeat(3000) + i)
    db.exec('COMMIT')
  }

  const snapshot = (db: Database) => JSON.stringify(rows(db, 'SELECT id, v FROM t ORDER BY id'))

  it('after a power failure at any write, the database is the old state or the new one', () => {
    const files = committed()
    const restoreDisk = () => {
      const vfs = new MemoryVfs()
      for (const [name, data] of files) vfs.files.set(name, data.slice())
      return vfs
    }
    const oldState = snapshot(Database.open('test.db', { vfs: restoreDisk() }))
    const finished = Database.open('test.db', { vfs: restoreDisk() })
    transaction(finished)
    const newState = snapshot(finished)

    const outcomes = { old: 0, new: 0 }
    for (let n = 0; ; n++) {
      const vfs = restoreDisk()
      const db = Database.open('test.db', { vfs })
      vfs.crashAfterWrites(n)
      let crashed = false
      try {
        transaction(db)
      } catch (error) {
        if (!(error instanceof PowerFailure)) throw error
        crashed = true
      }
      // Power back on; the process restarts and opens the database again.
      vfs.restore()
      const state = snapshot(Database.open('test.db', { vfs }))
      if (state === oldState) outcomes.old++
      else if (state === newState) outcomes.new++
      else throw new Error(`crash after ${n} writes left a database that is neither old nor new`)
      expect(vfs.exists('test.db-journal')).toBe(false) // a hot journal was played back and deleted
      if (!crashed) break
    }
    // Crashes before the journal was deleted roll back; only the deletion commits.
    expect(outcomes.old).toBeGreaterThan(10)
    expect(outcomes.new).toBeGreaterThanOrEqual(1)
  }, 60_000)

  it('the journal holds the original pages, written before the database file is touched', () => {
    const vfs = new MemoryVfs()
    for (const [name, data] of committed()) vfs.files.set(name, data)
    transaction(Database.open('test.db', { vfs }))
    const writes = vfs.operations.filter((op) => !op.startsWith('truncate'))
    const firstDbWrite = writes.findIndex((op) => op.startsWith('write test.db @'))
    const lastJournalWrite = writes.findLastIndex((op) => op.startsWith('write test.db-journal'))
    expect(lastJournalWrite).toBeLessThan(firstDbWrite)
    expect(writes.at(-1)).toBe('delete test.db-journal') // the commit point is the last step
  })
})
