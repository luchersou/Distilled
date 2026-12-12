import { describe, expect, it } from 'vitest'
import { Database, MemoryVfs } from '../src/index.ts'

function open() {
  return Database.open('test.db', { vfs: new MemoryVfs() })
}

/** The single value of a one-row, one-column query. */
function value(db: Database, sql: string, ...params: unknown[]) {
  return Object.values(db.prepare(sql).get(...params)!)[0]
}

describe('tables and rows', () => {
  it('creates, inserts, selects', () => {
    const db = open()
    db.exec('CREATE TABLE users(id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT)')
    const insert = db.prepare('INSERT INTO users(name, email) VALUES (?, ?)')
    expect(insert.run('ada', 'ada@example.com')).toEqual({ changes: 1, lastInsertRowid: 1 })
    expect(insert.run('grace', null)).toEqual({ changes: 1, lastInsertRowid: 2 })
    expect(db.prepare('SELECT * FROM users').all()).toEqual([
      { id: 1, name: 'ada', email: 'ada@example.com' },
      { id: 2, name: 'grace', email: null },
    ])
  })

  it('INTEGER PRIMARY KEY is the rowid: NULL picks the largest + 1', () => {
    const db = open()
    db.exec('CREATE TABLE t(id INTEGER PRIMARY KEY, v)')
    db.exec('INSERT INTO t VALUES (10, 1), (NULL, 2), (5, 3)')
    expect(db.prepare('SELECT rowid, id, v FROM t').all()).toEqual([
      { rowid: 5, id: 5, v: 3 },
      { rowid: 10, id: 10, v: 1 },
      { rowid: 11, id: 11, v: 2 },
    ])
  })

  it('a table without one has a hidden rowid', () => {
    const db = open()
    db.exec("CREATE TABLE t(v); INSERT INTO t VALUES ('a'), ('b')")
    expect(db.prepare('SELECT rowid, * FROM t').all()).toEqual([
      { rowid: 1, v: 'a' },
      { rowid: 2, v: 'b' },
    ])
  })

  it('UPDATE and DELETE report their changes', () => {
    const db = open()
    db.exec('CREATE TABLE t(id INTEGER PRIMARY KEY, n INTEGER)')
    for (let i = 1; i <= 10; i++) db.prepare('INSERT INTO t(n) VALUES (?)').run(i)
    expect(db.prepare('UPDATE t SET n = n * 10 WHERE n > 7').run().changes).toBe(3)
    expect(db.prepare('DELETE FROM t WHERE n < 5').run().changes).toBe(4)
    expect(db.prepare('SELECT n FROM t').all().map((r) => r.n)).toEqual([5, 6, 7, 80, 90, 100])
  })

  it('UPDATE can move a row to another rowid', () => {
    const db = open()
    db.exec('CREATE TABLE t(id INTEGER PRIMARY KEY, v); INSERT INTO t VALUES (1, 1), (2, 2)')
    db.exec('UPDATE t SET id = id + 100')
    expect(db.prepare('SELECT * FROM t').all()).toEqual([
      { id: 101, v: 1 },
      { id: 102, v: 2 },
    ])
  })

  it('DEFAULT values fill missing columns', () => {
    const db = open()
    db.exec("CREATE TABLE t(a, b TEXT DEFAULT 'none', c INTEGER DEFAULT -1); INSERT INTO t(a) VALUES (1)")
    expect(db.prepare('SELECT * FROM t').get()).toEqual({ a: 1, b: 'none', c: -1 })
  })

  it('reports unknown tables and columns at prepare time', () => {
    const db = open()
    db.exec('CREATE TABLE t(a)')
    expect(() => db.prepare('SELECT * FROM nope')).toThrow('no such table: nope')
    expect(() => db.prepare('SELECT b FROM t')).toThrow('no such column: b')
    expect(() => db.prepare('SELECT nofunc(a) FROM t')).toThrow('no such function: nofunc')
    expect(() => db.exec('CREATE TABLE t(x)')).toThrow('table t already exists')
    expect(() => db.prepare('SELEC 1')).toThrow('syntax error')
  })

  it('DROP TABLE frees its pages for reuse', () => {
    const db = open()
    db.exec('CREATE TABLE big(v); CREATE INDEX big_v ON big(v)')
    for (let i = 0; i < 300; i++) db.prepare('INSERT INTO big VALUES (?)').run('x'.repeat(200) + i)
    const size = db.pager.dbSize
    db.exec('DROP TABLE big')
    expect(() => db.prepare('SELECT * FROM big')).toThrow('no such table')
    db.exec('CREATE TABLE again(v)')
    for (let i = 0; i < 300; i++) db.prepare('INSERT INTO again VALUES (?)').run('x'.repeat(200) + i)
    expect(db.pager.dbSize).toBeLessThanOrEqual(size)
  })
})

describe('types and affinity', () => {
  it('a column converts values to its affinity when it can', () => {
    const db = open()
    db.exec('CREATE TABLE t(i INTEGER, r REAL, s TEXT, n NUMERIC, b BLOB)')
    db.exec("INSERT INTO t VALUES ('42', '1.5', 42, '3.0', '7')")
    db.exec("INSERT INTO t VALUES ('abc', 3, 1.5, 'x', 7)")
    expect(db.prepare('SELECT typeof(i), typeof(r), typeof(s), typeof(n), typeof(b) FROM t').all().map(Object.values)).toEqual([
      ['integer', 'real', 'text', 'integer', 'text'],
      ['text', 'real', 'text', 'text', 'integer'],
    ])
    expect(db.prepare('SELECT * FROM t').all()).toEqual([
      { i: 42, r: 1.5, s: '42', n: 3, b: '7' },
      { i: 'abc', r: 3, s: '1.5', n: 'x', b: 7 },
    ])
  })

  it('comparisons apply the column affinity to the other side', () => {
    const db = open()
    db.exec("CREATE TABLE t(i INTEGER, s TEXT); INSERT INTO t VALUES (10, '10')")
    expect(value(db, "SELECT count(*) FROM t WHERE i = '10'")).toBe(1)
    expect(value(db, 'SELECT count(*) FROM t WHERE s = 10')).toBe(1)
    expect(value(db, "SELECT count(*) FROM t WHERE i < '9'")).toBe(0) // numeric: 10 < 9 is false
    expect(value(db, "SELECT '10' < '9'")).toBe(1) // two texts: compared as text
  })

  it('integer arithmetic stays integer; division by zero is NULL', () => {
    const db = open()
    expect(db.prepare('SELECT 7 / 2, 7 % 3, 7 / 2.0, 1 / 0, 5 % 0, -7 / 2').get()).toEqual({
      '7 / 2': 3,
      '7 % 3': 1,
      '7 / 2.0': 3.5,
      '1 / 0': null,
      '5 % 0': null,
      '-7 / 2': -3,
    })
    expect(value(db, "SELECT '3' + '4'")).toBe(7)
    expect(value(db, "SELECT '3abc' + 1")).toBe(4)
    expect(value(db, 'SELECT 9223372036854775807 + 1')).toBe(9223372036854775808) // overflow: becomes REAL
    expect(value(db, 'SELECT 9223372036854775807')).toBe(9223372036854775807n) // too big for a JS number: a bigint
  })

  it('NULL propagates, except where three-valued logic decides', () => {
    const db = open()
    expect(db.prepare('SELECT NULL = NULL, NULL + 1, NULL OR 1, NULL AND 0, NULL AND 1, NOT NULL, NULL IS NULL, 1 IS NOT NULL').get()).toEqual({
      'NULL = NULL': null,
      'NULL + 1': null,
      'NULL OR 1': 1,
      'NULL AND 0': 0,
      'NULL AND 1': null,
      'NOT NULL': null,
      'NULL IS NULL': 1,
      '1 IS NOT NULL': 1,
    })
  })

  it('functions', () => {
    const db = open()
    expect(
      db.prepare("SELECT length('héllo'), upper('abc'), lower('ABC'), abs(-3), substr('sqlite', 2, 3), coalesce(NULL, NULL, 'x'), ifnull(NULL, 2), typeof(1.0), 'a' || 1 || NULL").get(),
    ).toEqual({
      "length('héllo')": 5,
      "upper('abc')": 'ABC',
      "lower('ABC')": 'abc',
      'abs(-3)': 3,
      "substr('sqlite', 2, 3)": 'qli',
      "coalesce(NULL, NULL, 'x')": 'x',
      'ifnull(NULL, 2)': 2,
      'typeof(1.0)': 'real',
      "'a' || 1 || NULL": null,
    })
    expect(db.prepare("SELECT 'Hello' LIKE 'h%', 'abc' LIKE 'a_c', 'abc' LIKE 'b%'").get()).toEqual({
      "'Hello' LIKE 'h%'": 1,
      "'abc' LIKE 'a_c'": 1,
      "'abc' LIKE 'b%'": 0,
    })
  })

  it('binds parameters by position, JS integers as INTEGER', () => {
    const db = open()
    expect(db.prepare('SELECT ?1 + ?1 AS sum, ?2 AS text').get(21, 'x')).toEqual({ sum: 42, text: 'x' })
    expect(Object.values(db.prepare('SELECT typeof(?) AS a, typeof(?) AS b, typeof(?) AS c').get(2, 2.5, 10n)!)).toEqual(['integer', 'real', 'integer'])
  })
})

describe('queries', () => {
  function sales() {
    const db = open()
    db.exec('CREATE TABLE sales(id INTEGER PRIMARY KEY, region TEXT, product TEXT, amount INTEGER)')
    const rows: Array<[string, string, number | null]> = [
      ['north', 'apples', 10],
      ['north', 'pears', 5],
      ['south', 'apples', 7],
      ['south', 'apples', 3],
      ['east', 'pears', null],
      ['north', 'apples', 1],
    ]
    for (const row of rows) db.prepare('INSERT INTO sales(region, product, amount) VALUES (?, ?, ?)').run(...row)
    return db
  }

  it('aggregates over the whole table', () => {
    const db = sales()
    expect(db.prepare('SELECT count(*), count(amount), sum(amount), avg(amount), min(amount), max(amount), total(amount) FROM sales').get()).toEqual({
      'count(*)': 6,
      'count(amount)': 5,
      'sum(amount)': 26,
      'avg(amount)': 5.2,
      'min(amount)': 1,
      'max(amount)': 10,
      'total(amount)': 26,
    })
  })

  it('an aggregate of no rows is still one row', () => {
    const db = sales()
    expect(db.prepare("SELECT count(*), sum(amount), total(amount), max(amount) FROM sales WHERE region = 'west'").all()).toEqual([
      { 'count(*)': 0, 'sum(amount)': null, 'total(amount)': 0, 'max(amount)': null },
    ])
  })

  it('GROUP BY, HAVING, ORDER BY', () => {
    const db = sales()
    expect(
      db.prepare('SELECT region, count(*) AS n, sum(amount) AS total FROM sales GROUP BY region HAVING n > 1 ORDER BY total DESC').all(),
    ).toEqual([
      { region: 'north', n: 3, total: 16 },
      { region: 'south', n: 2, total: 10 },
    ])
    expect(db.prepare('SELECT region, product, sum(amount) FROM sales GROUP BY region, product ORDER BY 1, 2').all().map(Object.values)).toEqual([
      ['east', 'pears', null],
      ['north', 'apples', 11],
      ['north', 'pears', 5],
      ['south', 'apples', 10],
    ])
  })

  it('ORDER BY sorts NULL first, then numbers, then text; LIMIT and OFFSET', () => {
    const db = open()
    db.exec("CREATE TABLE t(v); INSERT INTO t VALUES ('b'), (3), (NULL), (1.5), ('a'), (2)")
    expect(db.prepare('SELECT v FROM t ORDER BY v').all().map((r) => r.v)).toEqual([null, 1.5, 2, 3, 'a', 'b'])
    expect(db.prepare('SELECT v FROM t ORDER BY v DESC LIMIT 2').all().map((r) => r.v)).toEqual(['b', 'a'])
    expect(db.prepare('SELECT v FROM t ORDER BY v LIMIT 2 OFFSET 3').all().map((r) => r.v)).toEqual([3, 'a'])
    expect(db.prepare('SELECT v FROM t LIMIT 0').all()).toEqual([])
  })

  it('an index answers the same as a scan', () => {
    const db = open()
    db.exec('CREATE TABLE t(id INTEGER PRIMARY KEY, a INTEGER, b TEXT)')
    for (let i = 0; i < 500; i++) db.prepare('INSERT INTO t(a, b) VALUES (?, ?)').run(i % 37, `b${i % 11}`)
    const queries = [
      'SELECT id FROM t WHERE a = 5',
      "SELECT id FROM t WHERE a = '5'",
      'SELECT id FROM t WHERE a > 30',
      'SELECT id FROM t WHERE a >= 10 AND a < 12',
      "SELECT id FROM t WHERE b = 'b3' AND a = 3",
      "SELECT id FROM t WHERE b = 'b3' AND a > 30",
      'SELECT id FROM t WHERE a = 5 AND id > 200',
    ]
    const before = queries.map((q) => db.prepare(q).all().map((r) => r.id).sort((x, y) => Number(x) - Number(y)))
    db.exec('CREATE INDEX t_a ON t(a); CREATE INDEX t_ba ON t(b, a)')
    const after = queries.map((q) => db.prepare(q).all().map((r) => r.id).sort((x, y) => Number(x) - Number(y)))
    expect(after).toEqual(before)
    expect(before.every((ids) => ids.length > 0)).toBe(true)
  })
})

describe('constraints', () => {
  it('NOT NULL', () => {
    const db = open()
    db.exec('CREATE TABLE t(a NOT NULL)')
    expect(() => db.exec('INSERT INTO t VALUES (NULL)')).toThrow('NOT NULL constraint failed: t.a')
  })

  it('UNIQUE indexes and the INTEGER PRIMARY KEY', () => {
    const db = open()
    db.exec('CREATE TABLE t(id INTEGER PRIMARY KEY, email TEXT); CREATE UNIQUE INDEX t_email ON t(email)')
    db.exec("INSERT INTO t VALUES (1, 'a@x'), (2, NULL), (3, NULL)") // NULLs never conflict
    expect(() => db.exec("INSERT INTO t VALUES (4, 'a@x')")).toThrow('UNIQUE constraint failed: t.email')
    expect(() => db.exec("INSERT INTO t VALUES (1, 'b@x')")).toThrow('UNIQUE constraint failed: t.id')
    expect(() => db.exec("UPDATE t SET email = 'a@x' WHERE id = 2")).toThrow('UNIQUE constraint failed: t.email')
    db.exec('CREATE TABLE u(v); INSERT INTO u VALUES (1), (1)')
    expect(() => db.exec('CREATE UNIQUE INDEX u_v ON u(v)')).toThrow('UNIQUE constraint failed: u.v')
  })

  it('a failed statement changes nothing (each statement is atomic)', () => {
    const db = open()
    db.exec('CREATE TABLE t(id INTEGER PRIMARY KEY)')
    expect(() => db.exec('INSERT INTO t VALUES (1), (2), (1)')).toThrow('UNIQUE constraint failed')
    expect(db.prepare('SELECT * FROM t').all()).toEqual([])
  })
})

describe('EXPLAIN', () => {
  it('shows the bytecode', () => {
    const db = open()
    db.exec('CREATE TABLE t(a, b)')
    const ops = db.prepare('EXPLAIN SELECT b FROM t WHERE a > 1').all()
    expect(ops[0]).toMatchObject({ addr: 0, opcode: 'Init' })
    expect(ops.map((op) => op.opcode)).toEqual([
      'Init',
      'OpenRead',
      'Rewind',
      'Column',
      'Integer',
      'Gt',
      'IfNot',
      'Column',
      'ResultRow',
      'Next',
      'Halt',
      'Transaction',
      'Goto',
    ])
  })

  it('EXPLAIN QUERY PLAN names the access path', () => {
    const db = open()
    db.exec('CREATE TABLE t(id INTEGER PRIMARY KEY, a, b); CREATE INDEX t_a ON t(a)')
    const plan = (sql: string) => db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((r) => r.detail)
    expect(plan('SELECT * FROM t')).toEqual(['SCAN t'])
    expect(plan('SELECT * FROM t WHERE id = 5')).toEqual(['SEARCH t USING INTEGER PRIMARY KEY (rowid=?)'])
    expect(plan('SELECT * FROM t WHERE a = 5')).toEqual(['SEARCH t USING INDEX t_a (a=?)'])
    expect(plan('SELECT * FROM t WHERE a > 5 AND a < 9')).toEqual(['SEARCH t USING INDEX t_a (a>? AND a<?)'])
    expect(plan('SELECT * FROM t ORDER BY b')).toEqual(['SCAN t', 'USE TEMP B-TREE FOR ORDER BY'])
  })
})
