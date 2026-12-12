# SQLite — conceptual model

A small, readable reimplementation of the core ideas behind
[**SQLite**](https://github.com/sqlite/sqlite), the embedded SQL database
engine. It is meant to be studied, not used in production: about 3,400
lines of code (about 4,300 with comments) that show how the real engine
works, from the SQL text down to the bytes on disk.

It writes the real file format. The real SQLite opens the files this model
writes, passes them through `PRAGMA integrity_check`, and gives the same
answers. The model reads the files the real SQLite writes, and the real
SQLite rolls back a journal this model leaves behind after a crash. The
tests check all of this against `node:sqlite`.

Original project: **https://github.com/sqlite/sqlite**

## Architecture in one picture

```
  db.prepare("SELECT name FROM users WHERE age > ?")
        │
        ▼
  tokenizer, parser ──► parse tree
        │
        ▼
  compiler ──► a program for the VDBE           0 Init       0 8
        │      (the WHERE planner picks a scan   1 OpenRead   0 2
        │       or an index seek)                2 Rewind     0 7
        ▼                                        3 Column     0 1 1
  VDBE: a register machine. step() runs          ...
        │  until a ResultRow (a row for          6 ResultRow  4 1
        │  the caller) or a Halt                 7 Next       0 3
        ▼
  B-trees: one per table (keyed by rowid) and one per index (keyed by the
        │  indexed columns + rowid), in 4 KiB pages; cells, overflow pages,
        │  a freelist; splits and merges keep every leaf at the same depth
        ▼
  pager: the page cache and atomic commit. Before a page first changes, its
        │  original goes into the rollback journal; commit = sync the journal,
        │  write the pages, delete the journal. A journal found on open is
        ▼  "hot": a commit was interrupted, so the old pages are copied back.
  VFS: the file system (node:fs, or an in-memory disk that can lose power)
```

| Concept | Where |
| --- | --- |
| Tokenizer and recursive-descent parser for the SQL subset | [src/sql/parser.ts](src/sql/parser.ts) |
| The schema, stored in `sqlite_schema` as CREATE statements | [src/schema.ts](src/schema.ts) |
| Compiler: the program frame, CREATE and DROP | [src/compiler/index.ts](src/compiler/index.ts) |
| Expressions to registers; column affinity in comparisons | [src/compiler/expr.ts](src/compiler/expr.ts) |
| The WHERE planner: rowid lookup, index seek or full scan | [src/compiler/where.ts](src/compiler/where.ts) |
| SELECT: ORDER BY and GROUP BY through sorters, aggregates, LIMIT | [src/compiler/select.ts](src/compiler/select.ts) |
| INSERT, UPDATE, DELETE; constraints; index maintenance | [src/compiler/write.ts](src/compiler/write.ts) |
| The VDBE: opcodes, registers, cursors, sorters | [src/vdbe/vdbe.ts](src/vdbe/vdbe.ts) |
| Values: storage classes, affinity, arithmetic, functions, aggregates | [src/vdbe/values.ts](src/vdbe/values.ts) |
| Records (serial types) and varints | [src/record.ts](src/record.ts) |
| B-trees: pages, cells, overflow, freelist, balance, cursors | [src/btree.ts](src/btree.ts) |
| Pager: cache, rollback journal, hot-journal playback, statement savepoints | [src/pager.ts](src/pager.ts) |
| VFS: `NodeVfs`, and `MemoryVfs` with simulated power failures | [src/os/vfs.ts](src/os/vfs.ts) |
| The connection: prepare, run, transactions, EXPLAIN | [src/database.ts](src/database.ts) |

## Getting started

```bash
cd sqlite
npm install
npm test          # run the test suite (vitest)
npm run typecheck # type-check with tsc
npm run example   # bytecode, B-tree pages, an index, a crash and its recovery
```

The example and the compatibility tests need Node.js 22.18 or later (it runs
TypeScript directly, and `node:sqlite` is the reference).

## API

```ts
import { Database } from './src/index.ts'

const db = Database.open('app.db') // a file on disk, in the real format
db.exec(`
  CREATE TABLE users(id INTEGER PRIMARY KEY, name TEXT NOT NULL, age INTEGER);
  CREATE INDEX users_age ON users(age);
`)

const insert = db.prepare('INSERT INTO users(name, age) VALUES (?, ?)')
insert.run('ada', 36) // { changes: 1, lastInsertRowid: 1 }

db.prepare('SELECT name FROM users WHERE age > ?').all(30) // [{ name: 'ada' }]
db.prepare('SELECT count(*) AS n FROM users').get() // { n: 1 }

db.exec('BEGIN')
insert.run('grace', 45)
db.exec('ROLLBACK')

db.prepare('EXPLAIN SELECT * FROM users').all() // the bytecode, one row per instruction
db.prepare('EXPLAIN QUERY PLAN SELECT * FROM users WHERE age = 36').all()
// [{ id: 2, parent: 0, notused: 0, detail: 'SEARCH users USING INDEX users_age (age=?)' }]

db.close()
```

- `Database.open(filename, { vfs })`: `NodeVfs` by default. `MemoryVfs` keeps
  the files in memory; `vfs.crashAfterWrites(n)` makes every operation after
  the next `n` writes throw `PowerFailure`, to test crash recovery.
- `db.exec(sql)` runs one or more statements; `db.prepare(sql)` compiles one.
- `statement.run(...params)`, `.all(...params)`, `.get(...params)`,
  `.iterate(...params)`. Parameters are `?` or `?NNN`. A JavaScript integer
  binds as INTEGER, any other number as REAL. Integers come back as numbers
  when they fit exactly, otherwise as bigints.
- `statement.program.ops` is the compiled program; `formatProgram(ops)`
  prints it as the sqlite3 shell does.

The SQL subset:

- `CREATE TABLE` with column types, `INTEGER PRIMARY KEY`, `NOT NULL` and
  `DEFAULT`.
- `CREATE [UNIQUE] INDEX`, `DROP TABLE` and `DROP INDEX`, with
  `IF [NOT] EXISTS`.
- `INSERT ... VALUES` (several rows), `UPDATE`, `DELETE`.
- `SELECT` on one table, with `WHERE`, `GROUP BY`, `HAVING`, `ORDER BY`
  (by expression, alias or column number) and `LIMIT`/`OFFSET`.
- Operators `OR AND NOT = != < <= > >= + - * / % || LIKE BETWEEN IS [NOT] NULL`.
- Functions `length upper lower abs typeof coalesce ifnull substr`.
- Aggregates `count sum total avg min max`.
- `BEGIN`, `COMMIT`, `ROLLBACK`, `EXPLAIN` and `EXPLAIN QUERY PLAN`.

### Behaviors that match SQLite

- **The file format.** The 100-byte header, the four page types, cells with
  varint sizes, the local-payload rule for overflow, overflow chains,
  freelist trunk pages, records with serial types (0 and 1 as types 8 and
  9), an `INTEGER PRIMARY KEY` stored as NULL in the record.
- **The rollback journal.** It uses the real header, nonce and checksums. The
  order is: journal, sync, database pages, sync, delete the journal (the
  commit point). A hot journal is played back on open, by this model or by
  the real SQLite.
- **Affinity.** A column's declared type decides its affinity (INTEGER, TEXT,
  NUMERIC, REAL, BLOB). Values are converted on the way in: `'42'` into an
  INTEGER column is stored as `42`. Comparisons with a column apply its
  affinity to the other side.
- **Arithmetic.** Integers stay integers (`7 / 2` is `3`). Overflow turns into
  REAL. Division by zero gives NULL.
- **NULL.** Three-valued logic: `NULL AND 0` is `0`, `NULL OR 1` is `1`.
- **Sort order.** NULL, then numbers, then text by bytes, then blobs. In
  GROUP BY, all NULLs form one group.
- **Aggregates.** `sum()` of no rows is NULL and `total()` is `0.0`.
  `count(*)` on an empty table is one row with `0`. Float sums use
  Kahan-Babuska-Neumaier compensation, as since 3.43.
- **Atomic statements.** A statement that fails partway leaves nothing
  behind. Inside `BEGIN`, only that statement is undone (the statement
  savepoint).
- **Constraints.** Error messages read as in SQLite: `NOT NULL constraint
  failed: t.a` and `UNIQUE constraint failed: t.email`. NULLs never conflict
  in a UNIQUE index.
- **The schema cookie.** A schema change bumps the cookie. A statement
  compiled against an old schema notices at its `Transaction` opcode and is
  compiled again; another connection reloads the schema.
- **Bytecode.** Opcode names and the program frame follow SQLite: `Init`,
  then the body, then `Halt`, `Transaction` and `Goto 1`. The same goes for
  `Column`, `Rewind`/`Next`, `SeekGE`/`IdxGT`, `MakeRecord`, `Sorter*`,
  `AggStep`/`AggFinal`, `Gosub`/`Return`, `RowSetAdd`/`RowSetRead` and the
  others.
- **EXPLAIN QUERY PLAN.** It prints the same strings as SQLite for the plans
  the model makes: `SCAN t`, `SEARCH t USING INTEGER PRIMARY KEY (rowid=?)`,
  `SEARCH t USING INDEX i (a=? AND b>?)`, `USE TEMP B-TREE FOR ORDER BY` and
  `USE TEMP B-TREE FOR GROUP BY`.
- **CREATE INDEX on a filled table.** Rows go through a sorter, then into the
  index.

## What this model leaves out

- **WAL mode**, locking, and connections in other processes. Connections in
  one process see each other's commits through the change counter.
- **Spilling dirty pages before commit.** A transaction must fit in memory.
- **Balancing across siblings.** SQLite redistributes cells among three
  neighbouring pages. Here a page that overflows splits into evenly filled
  pages, and a page that empties merges its divider into a sibling.
- **A cost-based planner.** There are no statistics (`ANALYZE`), no covering
  indexes, no `OR` or `IN` optimizations, and no index used for ORDER BY or
  GROUP BY. The whole WHERE clause is still tested on every row an index
  returns.
- **Joins, subqueries, views, triggers, DISTINCT, compound SELECTs, CTEs,
  window functions.**
- **Table constraints and automatic indexes**: PRIMARY KEY other than
  INTEGER PRIMARY KEY, UNIQUE columns, CHECK, FOREIGN KEY, AUTOINCREMENT,
  collations, DESC index columns. `WITHOUT ROWID` and virtual tables are
  also left out.
- **Comparisons store results.** In SQLite, `Lt` and the other comparison
  opcodes jump. Here they store 1, 0 or NULL in a register, and `If` or
  `IfNot` jumps.
- **`PRAGMA`, `VACUUM`, autovacuum, UTF-16, page sizes other than 4096 for
  new files, mmap, the shell.**

## Tests

| File | What it covers |
| --- | --- |
| [test/record.test.ts](test/record.test.ts) | Varints, record encoding, serial types, sort order |
| [test/btree.test.ts](test/btree.test.ts) | Table and index trees: thousands of rows in any order, splits and merges, overflow, freelist reuse, stale cursors |
| [test/sql.test.ts](test/sql.test.ts) | SQL semantics: affinity, arithmetic, NULL, functions, aggregates, GROUP BY and HAVING, ORDER BY and LIMIT, indexes vs. scans, constraints, EXPLAIN |
| [test/transactions.test.ts](test/transactions.test.ts) | BEGIN/COMMIT/ROLLBACK, statement rollback, two connections, a power failure at every write (the database is always the old state or the new one), the order of writes |
| [test/compat.test.ts](test/compat.test.ts) | Against the real SQLite (`node:sqlite`): integrity check and identical answers on files written by either side, a hot journal rolled back by the real SQLite, identical query plans, random changes compared row by row |
