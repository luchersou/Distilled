/**
 * The model against the real SQLite (node:sqlite): the same files, the
 * same answers.
 */
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { Database, MemoryVfs, PowerFailure } from '../src/index.ts'

const dir = mkdtempSync(join(tmpdir(), 'sqlite-model-'))
let files = 0
const newFile = () => join(dir, `db${++files}.db`)

/** Rows as plain objects (node:sqlite returns null-prototype objects). */
const plain = (rows: unknown[]) => JSON.parse(JSON.stringify(rows, (_k, v: unknown) => (typeof v === 'bigint' ? Number(v) : v)))

function integrity(file: string): string {
  const real = new DatabaseSync(file, { readOnly: true })
  const result = real.prepare('PRAGMA integrity_check').all().map((r) => (r as { integrity_check: string }).integrity_check).join('; ')
  real.close()
  return result
}

const SCHEMA = `
  CREATE TABLE people(id INTEGER PRIMARY KEY, name TEXT NOT NULL, city TEXT, age INTEGER, score REAL, bio BLOB);
  CREATE INDEX people_city ON people(city);
  CREATE INDEX people_age_name ON people(age, name);
`
const QUERIES = [
  'SELECT * FROM people ORDER BY id',
  "SELECT id, name FROM people WHERE city = 'Lisbon' ORDER BY id",
  'SELECT city, count(*) AS n, avg(age) AS avg_age, min(name), max(score) FROM people GROUP BY city ORDER BY city',
  'SELECT age, count(*) FROM people WHERE age BETWEEN 30 AND 40 GROUP BY age HAVING count(*) > 1 ORDER BY 2 DESC, 1',
  'SELECT name, length(bio), typeof(score) FROM people WHERE age > 60 ORDER BY name LIMIT 5 OFFSET 2',
  'SELECT sum(score), total(age), count(bio) FROM people',
]

/** One transaction: on a real disk, a commit per row would wait on 1500 fsyncs. */
function fill(run: (sql: string, ...params: unknown[]) => void, seed = 1): void {
  run('BEGIN')
  const cities = ['Lisbon', 'Porto', 'Recife', null, 'Kyoto']
  for (let i = 0; i < 1500; i++) {
    seed = (seed * 1103515245 + 12345) % 2147483648
    const bio = i % 97 === 0 ? new Uint8Array(6000).fill(i % 256) : null // some rows spill into overflow pages
    run('INSERT INTO people(name, city, age, score, bio) VALUES (?, ?, ?, ?, ?)', `person ${seed % 10007}`, cities[seed % 5], seed % 90, (seed % 1000) / 8, bio)
  }
  run('DELETE FROM people WHERE id % 7 = 0')
  run("UPDATE people SET city = 'Lisbon', score = score + 0.5 WHERE id % 11 = 0")
  run('COMMIT')
}

describe('files written by the model', () => {
  it('pass the real integrity check and give the same answers', () => {
    const file = newFile()
    const db = Database.open(file)
    db.exec(SCHEMA)
    fill((sql, ...params) => db.prepare(sql).run(...params))
    const mine = QUERIES.map((q) => db.prepare(q).all())
    db.close()

    expect(integrity(file)).toBe('ok')
    const real = new DatabaseSync(file, { readOnly: true })
    const theirs = QUERIES.map((q) => real.prepare(q).all())
    expect(plain(mine)).toEqual(plain(theirs))
    real.close()
  })

  it('can be changed by the real SQLite and read back by the model', () => {
    const file = newFile()
    const db = Database.open(file)
    db.exec("CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT); INSERT INTO t(v) VALUES ('model')")
    db.close()

    const real = new DatabaseSync(file)
    real.exec("INSERT INTO t(v) VALUES ('real'); CREATE TABLE u(x); INSERT INTO u VALUES (42)")
    real.close()

    const again = Database.open(file)
    expect(again.prepare('SELECT v FROM t').all()).toEqual([{ v: 'model' }, { v: 'real' }])
    expect(again.prepare('SELECT x FROM u').get()).toEqual({ x: 42 })
  })
})

describe('files written by the real SQLite', () => {
  it('are read, and written, by the model', () => {
    const file = newFile()
    const real = new DatabaseSync(file)
    real.exec(SCHEMA)
    const insert = real.prepare('INSERT INTO people(name, city, age, score, bio) VALUES (?, ?, ?, ?, ?)')
    fill((sql, ...params) => (sql.startsWith('INSERT') ? insert : real.prepare(sql)).run(...(params as [])))
    const theirs = QUERIES.map((q) => real.prepare(q).all())
    real.close()

    const db = Database.open(file)
    expect(plain(QUERIES.map((q) => db.prepare(q).all()))).toEqual(plain(theirs))
    db.exec("DELETE FROM people WHERE city = 'Porto'; INSERT INTO people(name) VALUES ('new')")
    db.close()
    expect(integrity(file)).toBe('ok')
  })
})

describe('the rollback journal', () => {
  it('a hot journal left by a model crash is rolled back by the real SQLite', () => {
    const vfs = new MemoryVfs()
    const db = Database.open('crash.db', { vfs })
    db.exec("CREATE TABLE t(v); INSERT INTO t VALUES ('committed')")
    // Crash in the middle of writing the new pages into the database file:
    // the file is half old, half new, and the journal has the old pages.
    const before = vfs.operations.length
    db.exec('BEGIN')
    for (let i = 0; i < 300; i++) db.prepare('INSERT INTO t VALUES (?)').run('uncommitted'.repeat(20))
    const journalWrites = 1 + vfs.operations.length - before
    vfs.crashAfterWrites(journalWrites + 3)
    expect(() => db.exec('COMMIT')).toThrow(PowerFailure)
    expect(vfs.files.has('crash.db-journal')).toBe(true)

    const file = newFile()
    writeFileSync(file, vfs.files.get('crash.db')!)
    writeFileSync(file + '-journal', vfs.files.get('crash.db-journal')!)
    const real = new DatabaseSync(file) // opening finds the hot journal and plays it back
    expect(plain(real.prepare('SELECT * FROM t').all())).toEqual([{ v: 'committed' }])
    expect(real.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' })
    real.close()
    expect(() => readFileSync(file + '-journal')).toThrow() // and deleted it
  })
})

describe('the query planner', () => {
  it('chooses what the real one chooses, for the plans this model knows', () => {
    const file = newFile()
    const real = new DatabaseSync(file)
    real.exec(SCHEMA)
    real.close()
    const db = Database.open(file)
    const queries = [
      'SELECT * FROM people',
      'SELECT * FROM people WHERE id = 5',
      "SELECT * FROM people WHERE city = 'Kyoto'",
      'SELECT * FROM people WHERE age = 30',
      "SELECT * FROM people WHERE age = 30 AND name = 'x'",
      'SELECT * FROM people WHERE age > 30',
      'SELECT * FROM people WHERE age > 30 AND age < 40',
      'SELECT * FROM people WHERE age = 30 AND name > ?',
      'SELECT * FROM people WHERE score > 3 ORDER BY score',
      'SELECT bio, count(*) FROM people GROUP BY bio',
    ]
    const reference = new DatabaseSync(file, { readOnly: true })
    for (const q of queries) {
      const theirs = reference.prepare(`EXPLAIN QUERY PLAN ${q}`).all().map((r) => (r as { detail: string }).detail)
      const mine = db.prepare(`EXPLAIN QUERY PLAN ${q}`).all().map((r) => r.detail)
      expect(mine, q).toEqual(theirs)
    }
    reference.close()
  })
})

describe('random changes', () => {
  it('leave the same rows as the real SQLite, in a file it accepts', () => {
    const file = newFile()
    const db = Database.open(file)
    const ref = new DatabaseSync(':memory:')
    const schema = 'CREATE TABLE t(id INTEGER PRIMARY KEY, a INTEGER, b TEXT, c REAL); CREATE INDEX ta ON t(a); CREATE INDEX tba ON t(b, a)'
    db.exec(schema)
    ref.exec(schema)
    let seed = 42
    const rand = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648
      return seed % n
    }
    for (let i = 0; i < 1500; i++) {
      const r = rand(10)
      let sql: string
      let params: unknown[]
      if (r < 5) {
        sql = 'INSERT INTO t(a, b, c) VALUES (?, ?, ?)'
        params = [rand(100), 'v'.repeat(rand(r === 0 ? 5000 : 300)) + rand(1000), rand(1000) / 7]
      } else if (r < 7) {
        sql = 'DELETE FROM t WHERE a = ?'
        params = [rand(100)]
      } else if (r < 8) {
        sql = 'UPDATE t SET b = ?, a = a + 1 WHERE id % 7 = ?'
        params = ['u'.repeat(rand(2000)), rand(7)]
      } else if (r < 9) {
        sql = 'DELETE FROM t WHERE id > ? AND id < ?'
        const x = rand(1500)
        params = [x, x + rand(200)]
      } else {
        sql = 'UPDATE t SET c = c * 2 WHERE b > ?'
        params = ['v'.repeat(rand(300))]
      }
      expect(db.prepare(sql).run(...params).changes, sql).toBe(Number(ref.prepare(sql).run(...(params as [])).changes))
    }
    const q = 'SELECT id, a, length(b), substr(b, -4), c FROM t ORDER BY id'
    expect(plain(db.prepare(q).all())).toEqual(plain(ref.prepare(q).all()))
    db.close()
    expect(integrity(file)).toBe('ok')
  }, 60_000)
})
