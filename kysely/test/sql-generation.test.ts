import { describe, expect, it } from 'vitest'
import { createPostgresDb, createSqliteDb } from './fixtures.ts'

const db = createSqliteDb()
const pg = createPostgresDb()

describe('select', () => {
  it('selects columns, aliases and qualified references', () => {
    const query = db.selectFrom('person').select(['id', 'person.first_name', 'age as years']).compile()

    expect(query.sql).toBe('select "id", "person"."first_name", "age" as "years" from "person"')
    expect(query.parameters).toEqual([])
  })

  it('accepts a single selection and accumulates repeated select calls', () => {
    const query = db.selectFrom('person').select('id').select('first_name').compile()

    expect(query.sql).toBe('select "id", "first_name" from "person"')
  })

  it('compiles selectAll to *', () => {
    expect(db.selectFrom('person').selectAll().compile().sql).toBe('select * from "person"')
  })

  it('binds where values as parameters and joins filters with and', () => {
    const query = db
      .selectFrom('person')
      .select('id')
      .where('age', '>=', 18)
      .where('first_name', 'like', 'J%')
      .compile()

    expect(query.sql).toBe('select "id" from "person" where "age" >= ? and "first_name" like ?')
    expect(query.parameters).toEqual([18, 'J%'])
  })

  it('compiles in lists and is null', () => {
    const query = db
      .selectFrom('person')
      .select('id')
      .where('id', 'in', [1, 2, 3])
      .where('last_name', 'is', null)
      .compile()

    expect(query.sql).toBe('select "id" from "person" where "id" in (?, ?, ?) and "last_name" is null')
    expect(query.parameters).toEqual([1, 2, 3])
  })

  it('compiles order by and limit', () => {
    const query = db
      .selectFrom('person')
      .select('id')
      .orderBy('age', 'desc')
      .orderBy('id')
      .limit(10)
      .compile()

    expect(query.sql).toBe('select "id" from "person" order by "age" desc, "id" limit ?')
    expect(query.parameters).toEqual([10])
  })

  it('compiles an inner join', () => {
    const query = db
      .selectFrom('person')
      .innerJoin('pet', 'pet.owner_id', 'person.id')
      .select(['person.first_name', 'pet.name as pet_name'])
      .where('pet.species', '=', 'dog')
      .compile()

    expect(query.sql).toBe(
      'select "person"."first_name", "pet"."name" as "pet_name" from "person" ' +
        'inner join "pet" on "pet"."owner_id" = "person"."id" where "pet"."species" = ?',
    )
    expect(query.parameters).toEqual(['dog'])
  })
})

describe('insert', () => {
  it('compiles a single row', () => {
    const query = db.insertInto('person').values({ first_name: 'Jennifer', age: 30 }).compile()

    expect(query.sql).toBe('insert into "person" ("first_name", "age") values (?, ?)')
    expect(query.parameters).toEqual(['Jennifer', 30])
  })

  it('fills columns missing from some rows with the dialect default', () => {
    const rows = [
      { first_name: 'Jennifer', last_name: 'Aniston', age: 30 },
      { first_name: 'Arnold', age: 40 },
    ]

    const sqlite = db.insertInto('person').values(rows).compile()
    const postgres = pg.insertInto('person').values(rows).compile()

    expect(sqlite.sql).toBe('insert into "person" ("first_name", "last_name", "age") values (?, ?, ?), (?, null, ?)')
    expect(postgres.sql).toBe(
      'insert into "person" ("first_name", "last_name", "age") values ($1, $2, $3), ($4, default, $5)',
    )
    expect(sqlite.parameters).toEqual(['Jennifer', 'Aniston', 30, 'Arnold', 40])
  })

  it('compiles returning', () => {
    const query = db.insertInto('person').values({ first_name: 'Jennifer', age: 30 }).returning(['id', 'first_name']).compile()

    expect(query.sql).toBe('insert into "person" ("first_name", "age") values (?, ?) returning "id", "first_name"')
  })
})

describe('update', () => {
  it('compiles set, where and returning', () => {
    const query = db
      .updateTable('person')
      .set({ first_name: 'Jen', age: 31 })
      .where('id', '=', 1)
      .returning('age')
      .compile()

    expect(query.sql).toBe('update "person" set "first_name" = ?, "age" = ? where "id" = ? returning "age"')
    expect(query.parameters).toEqual(['Jen', 31, 1])
  })
})

describe('delete', () => {
  it('compiles delete with where', () => {
    const query = db.deleteFrom('pet').where('species', '=', 'cat').compile()

    expect(query.sql).toBe('delete from "pet" where "species" = ?')
    expect(query.parameters).toEqual(['cat'])
  })
})

describe('dialects', () => {
  it('compiles the same AST differently per dialect', () => {
    const sqlite = db.selectFrom('person').select('id').where('age', '>', 18).where('id', '<>', 5).compile()
    const postgres = pg.selectFrom('person').select('id').where('age', '>', 18).where('id', '<>', 5).compile()

    expect(sqlite.query).toEqual(postgres.query)
    expect(sqlite.sql).toBe('select "id" from "person" where "age" > ? and "id" <> ?')
    expect(postgres.sql).toBe('select "id" from "person" where "age" > $1 and "id" <> $2')
  })

  it('escapes double quotes inside identifiers', () => {
    // A column name the schema would never allow, cast through to test quoting.
    const query = db.selectFrom('person').select('a"b' as 'id').compile()
    expect(query.sql).toBe('select "a""b" from "person"')
  })
})
