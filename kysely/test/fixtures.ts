import { DatabaseSync } from 'node:sqlite'
import { Kysely, PostgresDialect, SqliteDialect, type Generated } from '../src/index.ts'

export interface PersonTable {
  id: Generated<number>
  first_name: string
  last_name: string | null
  age: number
}

export interface PetTable {
  id: Generated<number>
  name: string
  owner_id: number
  species: 'dog' | 'cat'
}

export interface Database {
  person: PersonTable
  pet: PetTable
}

export function createSqliteDb(): Kysely<Database> {
  return new Kysely<Database>({ dialect: new SqliteDialect({ database: new DatabaseSync(':memory:') }) })
}

export function createPostgresDb(): Kysely<Database> {
  return new Kysely<Database>({ dialect: new PostgresDialect() })
}

/** Opens an in-memory SQLite database with the schema above already created. */
export function createSqliteDbWithSchema(): Kysely<Database> {
  const database = new DatabaseSync(':memory:')
  database.exec(`
    create table person (
      id integer primary key autoincrement,
      first_name text not null,
      last_name text,
      age integer not null
    );
    create table pet (
      id integer primary key autoincrement,
      name text not null,
      owner_id integer not null references person (id),
      species text not null
    );
  `)
  return new Kysely<Database>({ dialect: new SqliteDialect({ database }) })
}
