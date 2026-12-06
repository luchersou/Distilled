/**
 * Type tests. Nothing here runs: Vitest's typecheck mode hands this file to
 * the TypeScript compiler. `expectTypeOf` asserts inferred types, and every
 * `@ts-expect-error` asserts that the line below it does NOT compile — if it
 * ever started compiling, the unused directive would itself be an error.
 */
import { describe, expectTypeOf, it } from 'vitest'
import type {
  DeleteResult,
  Insertable,
  InsertResult,
  Selectable,
  Updateable,
  UpdateResult,
} from '../src/index.ts'
import { createSqliteDb, type PersonTable } from './fixtures.ts'

const db = createSqliteDb()

describe('schema helpers', () => {
  it('Selectable unwraps generated columns', () => {
    expectTypeOf<Selectable<PersonTable>>().toEqualTypeOf<{
      id: number
      first_name: string
      last_name: string | null
      age: number
    }>()
  })

  it('Insertable makes generated and nullable columns optional', () => {
    expectTypeOf<Insertable<PersonTable>>().toEqualTypeOf<{
      first_name: string
      age: number
      id?: number | undefined
      last_name?: string | null
    }>()
  })

  it('Updateable makes every column optional', () => {
    expectTypeOf<Updateable<PersonTable>>().toEqualTypeOf<{
      id?: number
      first_name?: string
      last_name?: string | null
      age?: number
    }>()
  })
})

describe('select', () => {
  it('infers the row from the selected columns', () => {
    const query = db.selectFrom('person').select(['id', 'last_name'])
    expectTypeOf(query.execute()).resolves.toEqualTypeOf<{ id: number; last_name: string | null }[]>()
  })

  it('uses aliases and strips table qualifiers in result keys', () => {
    const query = db.selectFrom('person').select(['person.first_name', 'age as years'])
    expectTypeOf(query.executeTakeFirst()).resolves.toEqualTypeOf<
      { first_name: string; years: number } | undefined
    >()
  })

  it('accumulates repeated select calls', () => {
    const query = db.selectFrom('person').select('id').select('age')
    expectTypeOf(query.execute()).resolves.toEqualTypeOf<{ id: number; age: number }[]>()
  })

  it('selectAll returns every column', () => {
    expectTypeOf(db.selectFrom('pet').selectAll().execute()).resolves.toEqualTypeOf<
      { id: number; name: string; owner_id: number; species: 'dog' | 'cat' }[]
    >()
  })

  it('brings joined tables into scope', () => {
    const query = db
      .selectFrom('person')
      .innerJoin('pet', 'pet.owner_id', 'person.id')
      .select(['person.first_name', 'pet.species', 'pet.name as pet_name'])
    expectTypeOf(query.execute()).resolves.toEqualTypeOf<
      { first_name: string; species: 'dog' | 'cat'; pet_name: string }[]
    >()
  })

  it('keeps the result type through compile()', () => {
    const compiled = db.selectFrom('person').select('age').compile()
    expectTypeOf(compiled.__row).toEqualTypeOf<{ age: number } | undefined>()
  })

  it('rejects unknown tables and columns', () => {
    // @ts-expect-error no such table
    db.selectFrom('movie')
    // @ts-expect-error no such column
    db.selectFrom('person').select('name')
    // @ts-expect-error pet is not in scope without a join
    db.selectFrom('person').select('pet.name')
    // @ts-expect-error join condition must reference tables in scope
    db.selectFrom('person').innerJoin('pet', 'pet.owner_id', 'movie.id')
  })
})

describe('where', () => {
  it('accepts values of the column type', () => {
    db.selectFrom('person').where('age', '>', 18)
    db.selectFrom('person').where('person.first_name', '=', 'Jennifer')
    db.selectFrom('pet').where('species', 'in', ['dog', 'cat'])
    db.selectFrom('person').where('last_name', 'is', null)
  })

  it('rejects values of the wrong type', () => {
    // @ts-expect-error age is a number
    db.selectFrom('person').where('age', '>', '18')
    // @ts-expect-error species is a union of literals
    db.selectFrom('pet').where('species', '=', 'bird')
    // @ts-expect-error `in` needs an array
    db.selectFrom('person').where('id', 'in', 1)
    // @ts-expect-error unknown operator
    db.selectFrom('person').where('id', '===', 1)
  })
})

describe('insert / update / delete', () => {
  it('requires non-null columns on insert', () => {
    db.insertInto('person').values({ first_name: 'Jennifer', age: 30 })
    // @ts-expect-error age is required
    db.insertInto('person').values({ first_name: 'Jennifer' })
    // @ts-expect-error wrong type
    db.insertInto('person').values({ first_name: 'Jennifer', age: '30' })
  })

  it('returns counts without returning and rows with it', () => {
    expectTypeOf(db.insertInto('person').values({ first_name: 'J', age: 1 }).execute()).resolves.toEqualTypeOf<
      InsertResult[]
    >()
    expectTypeOf(
      db.insertInto('person').values({ first_name: 'J', age: 1 }).returning(['id', 'first_name as name']).execute(),
    ).resolves.toEqualTypeOf<{ id: number; name: string }[]>()
  })

  it('types update set and results', () => {
    expectTypeOf(db.updateTable('person').set({ age: 31 }).execute()).resolves.toEqualTypeOf<UpdateResult[]>()
    expectTypeOf(db.updateTable('person').set({ age: 31 }).returning('age').execute()).resolves.toEqualTypeOf<
      { age: number }[]
    >()
    // @ts-expect-error wrong type in set
    db.updateTable('person').set({ age: 'old' })
  })

  it('types delete results', () => {
    expectTypeOf(db.deleteFrom('pet').where('id', '=', 1).execute()).resolves.toEqualTypeOf<DeleteResult[]>()
    expectTypeOf(db.deleteFrom('pet').returning(['id', 'name']).execute()).resolves.toEqualTypeOf<
      { id: number; name: string }[]
    >()
  })
})
