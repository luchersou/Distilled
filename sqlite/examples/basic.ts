/**
 * A tour of the model: SQL compiled to bytecode, a table growing into a
 * B-tree of pages, an index changing the query plan, and a crash in the
 * middle of a commit that the rollback journal undoes.
 * Run it with `npm run example` (Node 24 runs TypeScript files directly).
 */
import { Database, formatProgram, MemoryVfs, PowerFailure } from '../src/index.ts'

const vfs = new MemoryVfs() // a simulated disk, so the example can pull the plug
const db = Database.open('shop.db', { vfs })

// 1. A table, some rows.
db.exec(`
  CREATE TABLE orders(id INTEGER PRIMARY KEY, customer TEXT NOT NULL, item TEXT, amount INTEGER);
`)
const insert = db.prepare('INSERT INTO orders(customer, item, amount) VALUES (?, ?, ?)')
const customers = ['ada', 'grace', 'linus', 'barbara']
db.exec('BEGIN')
for (let i = 0; i < 2000; i++) insert.run(customers[i % 4], `item ${i % 37}`, (i * 7) % 100)
db.exec('COMMIT')

// 2. Every statement is a program for the VDBE.
const query = 'SELECT customer, count(*) AS orders, sum(amount) AS total FROM orders WHERE amount > 50 GROUP BY customer ORDER BY total DESC'
console.log(`${query}\n`)
console.log(formatProgram(db.prepare(query).program.ops))
console.log()
console.table(db.prepare(query).all())

// 3. 2000 rows do not fit in one 4 KiB page: the table is a B-tree.
const root = db.btree.load(2)
console.log(`\nThe table is ${db.pager.dbSize - 1} pages. Its root (page 2) is an interior page with ${root.cells.length + 1} children.`)

// 4. An index changes the plan: from reading every row to a seek.
const lookup = "SELECT * FROM orders WHERE customer = 'grace' AND amount = 7"
const plan = () => db.prepare(`EXPLAIN QUERY PLAN ${lookup}`).all().map((row) => row.detail).join('; ')
console.log(`\nBefore the index: ${plan()}`)
db.exec('CREATE INDEX orders_customer_amount ON orders(customer, amount)')
console.log(`After the index:  ${plan()}`)
const found = db.prepare(lookup).all()
console.log(`${found.length} rows, the first:`, found[0])

// 5. A crash in the middle of a commit. The new pages are half-written
//    into the database file when the power goes...
const total = () => db.prepare('SELECT count(*) AS n, sum(amount) AS total FROM orders').get()
console.log('\nBefore the big transaction:', total())
db.exec('BEGIN')
db.exec('UPDATE orders SET amount = amount * 100')
db.exec("DELETE FROM orders WHERE customer = 'linus'")
vfs.crashAfterWrites(20) // 20 more writes: the journal's header, then some of the new pages
try {
  db.exec('COMMIT')
} catch (error) {
  if (!(error instanceof PowerFailure)) throw error
  console.log(`Power failure during COMMIT. On disk: shop.db, and a journal of ${vfs.files.get('shop.db-journal')!.length} bytes.`)
}

// ...and when the database is opened again, the hot journal puts the old pages back.
vfs.restore()
const reopened = Database.open('shop.db', { vfs })
console.log('After reopening:', reopened.prepare('SELECT count(*) AS n, sum(amount) AS total FROM orders').get())
console.log(`Journal still there? ${vfs.exists('shop.db-journal')}`)
