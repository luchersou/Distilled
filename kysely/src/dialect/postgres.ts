/**
 * A compile-only Postgres dialect.
 *
 * Its purpose is to show that a dialect's compiler is a *small diff* over the
 * shared one: Postgres numbers its parameters (`$1, $2`) instead of using `?`.
 * Talking to a real Postgres server would need a client library such as `pg`,
 * and this model has no runtime dependencies, so its driver is a stub that
 * returns no rows. Use it to inspect SQL with `compile()`.
 */
import { QueryCompiler } from '../query-compiler/query-compiler.ts'
import type { DatabaseConnection, Dialect, Driver, QueryResult } from './dialect.ts'

export class PostgresQueryCompiler extends QueryCompiler {
  protected override parameterPlaceholder(index: number): string {
    return `$${index}`
  }
}

export class PostgresDialect implements Dialect {
  createDriver(): Driver {
    return new DummyDriver()
  }

  createQueryCompiler(): QueryCompiler {
    return new PostgresQueryCompiler()
  }
}

/** A driver that never touches a database. */
export class DummyDriver implements Driver {
  readonly #connection: DatabaseConnection = {
    async executeQuery<R>(): Promise<QueryResult<R>> {
      return { rows: [] }
    },
  }

  async init(): Promise<void> {}

  async acquireConnection(): Promise<DatabaseConnection> {
    return this.#connection
  }

  async releaseConnection(): Promise<void> {}

  async destroy(): Promise<void> {}
}
