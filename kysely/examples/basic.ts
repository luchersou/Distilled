/**
 * A tour of the model against a real in-memory SQLite database.
 * Run it with `npm run example` (Node 24 runs TypeScript files directly).
 */
import { DatabaseSync } from 'node:sqlite'
import { CamelCasePlugin, Kysely, PostgresDialect, SqliteDialect, type Generated } from '../src/index.ts'

// 1. Describe the database once. Every query below is checked against this.
interface Database {
  person: {
    id: Generated<number>
    firstName: string
    lastName: string | null
    age: number
  }
  pet: {
    id: Generated<number>
    name: string
    ownerId: number
  }
}

const sqlite = new DatabaseSync(':memory:')
sqlite.exec(`
  create table person (id integer primary key, first_name text not null, last_name text, age integer not null);
  create table pet (id integer primary key, name text not null, owner_id integer not null);
`)

// 2. Pick a dialect. The plugin lets us write camelCase while the tables use snake_case.
const db = new Kysely<Database>({
  dialect: new SqliteDialect({ database: sqlite }),
  plugins: [new CamelCasePlugin()],
})

// 3. INSERT ... RETURNING: `jennifer` is typed as { id: number } | undefined.
const jennifer = await db
  .insertInto('person')
  .values({ firstName: 'Jennifer', lastName: 'Aniston', age: 30 })
  .returning('id')
  .executeTakeFirst()

await db.insertInto('person').values({ firstName: 'Arnold', age: 75 }).execute()
await db
  .insertInto('pet')
  .values([
    { name: 'Catto', ownerId: jennifer!.id },
    { name: 'Doggo', ownerId: jennifer!.id },
  ])
  .execute()

// 4. A builder is immutable, so a partial query can be reused as a base.
const owners = db.selectFrom('person').innerJoin('pet', 'pet.ownerId', 'person.id')

const petsOfJennifer = owners
  .select(['person.firstName as owner', 'pet.name as pet'])
  .where('person.firstName', '=', 'Jennifer')
  .orderBy('pet.name')

console.log('SQL:       ', petsOfJennifer.compile().sql)
console.log('Parameters:', petsOfJennifer.compile().parameters)
// rows: { owner: string; pet: string }[]
console.log('Rows:      ', await petsOfJennifer.execute())

// 5. UPDATE and DELETE report counts when there is no RETURNING clause.
console.log('Update:    ', await db.updateTable('person').set({ age: 31 }).where('id', '=', jennifer!.id).execute())
console.log('Delete:    ', await db.deleteFrom('pet').where('name', '=', 'Doggo').execute())

// 6. Same query, different dialect: only the compiled SQL changes.
const pg = new Kysely<Database>({ dialect: new PostgresDialect() })
console.log('Postgres:  ', pg.selectFrom('person').select('age').where('age', '>', 18).compile().sql)

await db.destroy()
