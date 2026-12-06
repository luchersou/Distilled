/**
 * A real dialect backed by `node:sqlite`, the SQLite client built into Node
 * (22.5+). It keeps the model free of runtime dependencies while still
 * running every example against an actual database.
 */
import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import { QueryCompiler, type CompiledQuery } from '../query-compiler/query-compiler.ts'
import type { DatabaseConnection, Dialect, Driver, QueryResult } from './dialect.ts'

export interface SqliteDialectConfig {
  /**
   * The user opens the database (`new DatabaseSync(':memory:')`) and hands
   * it over, so file paths, pragmas and options stay outside the dialect.
   */
  readonly database: DatabaseSync
}

export class SqliteDialect implements Dialect {
  readonly #config: SqliteDialectConfig

  constructor(config: SqliteDialectConfig) {
    this.#config = config
  }

  createDriver(): Driver {
    return new SqliteDriver(this.#config.database)
  }

  createQueryCompiler(): QueryCompiler {
    return new SqliteQueryCompiler()
  }
}

/** SQLite has no `default` keyword inside VALUES, so a missing column becomes `null`. */
export class SqliteQueryCompiler extends QueryCompiler {
  protected override visitDefaultInsertValue(): void {
    this.append('null')
  }
}

/**
 * SQLite is an embedded, single-file database: there is no server and no
 * connection pool, so the driver hands out the same connection every time.
 * (The real Kysely driver also serializes access with a mutex so that a
 * transaction spanning several `await`s is not interleaved with other
 * queries; this model has no transactions, so it can skip that.)
 */
class SqliteDriver implements Driver {
  readonly #connection: SqliteConnection
  readonly #database: DatabaseSync

  constructor(database: DatabaseSync) {
    this.#database = database
    this.#connection = new SqliteConnection(database)
  }

  async init(): Promise<void> {}

  async acquireConnection(): Promise<DatabaseConnection> {
    return this.#connection
  }

  async releaseConnection(): Promise<void> {}

  async destroy(): Promise<void> {
    this.#database.close()
  }
}

class SqliteConnection implements DatabaseConnection {
  readonly #database: DatabaseSync

  constructor(database: DatabaseSync) {
    this.#database = database
  }

  async executeQuery<R>(compiledQuery: CompiledQuery): Promise<QueryResult<R>> {
    const statement = this.#database.prepare(compiledQuery.sql)
    const parameters = compiledQuery.parameters as SQLInputValue[]

    // A statement that produces columns (SELECT, or anything with RETURNING)
    // is read with `all`; otherwise `run` reports how many rows changed.
    if (statement.columns().length > 0) {
      const rows = statement.all(...parameters).map((row) => ({ ...row }) as R)
      return { rows }
    }

    const { changes, lastInsertRowid } = statement.run(...parameters)
    return {
      rows: [],
      numAffectedRows: BigInt(changes),
      insertId: BigInt(lastInsertRowid),
    }
  }
}
