import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CamelCasePlugin, Kysely, SqliteDialect, type Generated } from '../src/index.ts'
import { createSqliteDbWithSchema, type Database } from './fixtures.ts'

describe('running queries against SQLite', () => {
  let db: Kysely<Database>

  beforeEach(async () => {
    db = createSqliteDbWithSchema()
    await db
      .insertInto('person')
      .values([
        { first_name: 'Jennifer', last_name: 'Aniston', age: 30 },
        { first_name: 'Arnold', age: 75 },
      ])
      .execute()
    await db
      .insertInto('pet')
      .values([
        { name: 'Catto', owner_id: 1, species: 'cat' },
        { name: 'Doggo', owner_id: 2, species: 'dog' },
      ])
      .execute()
  })

  afterEach(() => db.destroy())

  it('selects rows', async () => {
    const people = await db.selectFrom('person').select(['first_name', 'age as years']).orderBy('age').execute()

    expect(people).toEqual([
      { first_name: 'Jennifer', years: 30 },
      { first_name: 'Arnold', years: 75 },
    ])
  })

  it('filters with where and takes the first row', async () => {
    const person = await db.selectFrom('person').selectAll().where('last_name', 'is', null).executeTakeFirst()

    expect(person).toEqual({ id: 2, first_name: 'Arnold', last_name: null, age: 75 })
  })

  it('joins tables', async () => {
    const rows = await db
      .selectFrom('person')
      .innerJoin('pet', 'pet.owner_id', 'person.id')
      .select(['person.first_name', 'pet.name as pet_name'])
      .where('pet.species', '=', 'dog')
      .execute()

    expect(rows).toEqual([{ first_name: 'Arnold', pet_name: 'Doggo' }])
  })

  it('reports insert counts and ids without returning', async () => {
    const [result] = await db.insertInto('person').values({ first_name: 'Sylvester', age: 78 }).execute()

    expect(result).toEqual({ insertId: 3n, numInsertedRows: 1n })
  })

  it('returns rows from insert ... returning', async () => {
    const inserted = await db
      .insertInto('person')
      .values({ first_name: 'Sylvester', age: 78 })
      .returning(['id', 'first_name as name'])
      .executeTakeFirst()

    expect(inserted).toEqual({ id: 3, name: 'Sylvester' })
  })

  it('updates rows', async () => {
    const [result] = await db.updateTable('person').set({ age: 31 }).where('first_name', '=', 'Jennifer').execute()
    expect(result).toEqual({ numUpdatedRows: 1n })

    const updated = await db.updateTable('person').set({ last_name: 'S.' }).where('id', '=', 2).returning(['id', 'last_name']).execute()
    expect(updated).toEqual([{ id: 2, last_name: 'S.' }])
  })

  it('deletes rows', async () => {
    const [result] = await db.deleteFrom('pet').where('species', 'in', ['cat', 'dog']).execute()
    expect(result).toEqual({ numDeletedRows: 2n })

    const remaining = await db.selectFrom('pet').selectAll().execute()
    expect(remaining).toEqual([])
  })
})

describe('CamelCasePlugin', () => {
  interface CamelDatabase {
    petOwner: { id: Generated<number>; firstName: string; birthYear: number }
  }

  function createDb() {
    const database = new DatabaseSync(':memory:')
    database.exec('create table pet_owner (id integer primary key, first_name text not null, birth_year integer not null)')
    return new Kysely<CamelDatabase>({ dialect: new SqliteDialect({ database }) })
  }

  it('rewrites identifiers in the AST to snake_case', () => {
    const db = createDb().withPlugin(new CamelCasePlugin())
    const query = db.selectFrom('petOwner').select(['petOwner.firstName', 'birthYear as yearOfBirth']).where('firstName', '=', 'camelCase').compile()

    expect(query.sql).toBe(
      'select "pet_owner"."first_name", "birth_year" as "year_of_birth" from "pet_owner" where "first_name" = ?',
    )
    // Values are ValueNodes, not identifiers, so they are left alone.
    expect(query.parameters).toEqual(['camelCase'])
  })

  it('maps result rows back to camelCase', async () => {
    const db = createDb().withPlugin(new CamelCasePlugin())
    await db.insertInto('petOwner').values({ firstName: 'Jennifer', birthYear: 1969 }).execute()

    const rows = await db.selectFrom('petOwner').select(['firstName', 'birthYear as yearOfBirth']).execute()
    expect(rows).toEqual([{ firstName: 'Jennifer', yearOfBirth: 1969 }])
    await db.destroy()
  })

  it('does not change the instance it was added to', () => {
    const plain = createDb()
    plain.withPlugin(new CamelCasePlugin())

    expect(plain.selectFrom('petOwner').select('firstName').compile().sql).toBe('select "firstName" from "petOwner"')
  })
})
