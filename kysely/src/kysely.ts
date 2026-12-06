import type { Dialect } from './dialect/dialect.ts'
import { freeze } from './operation-node/nodes.ts'
import { parseTable } from './parser.ts'
import type { KyselyPlugin } from './plugin/kysely-plugin.ts'
import { DeleteQueryBuilder } from './query-builder/delete-query-builder.ts'
import { InsertQueryBuilder } from './query-builder/insert-query-builder.ts'
import type { DeleteResult, InsertResult, UpdateResult } from './query-builder/results.ts'
import { SelectQueryBuilder } from './query-builder/select-query-builder.ts'
import { UpdateQueryBuilder } from './query-builder/update-query-builder.ts'
import { QueryExecutor } from './query-executor/query-executor.ts'

export interface KyselyConfig {
  readonly dialect: Dialect
  readonly plugins?: ReadonlyArray<KyselyPlugin>
}

/**
 * The entry point. `DB` is the user's `Database` interface; it is never used
 * at runtime, only threaded through the builders so they can type-check
 * every table and column name against it.
 *
 * A `Kysely` instance does no work itself: it creates builders that start
 * with an empty AST for the right statement, all sharing one executor.
 */
export class Kysely<DB> {
  readonly #executor: QueryExecutor

  constructor(config: KyselyConfig | QueryExecutor) {
    if (config instanceof QueryExecutor) {
      this.#executor = config
    } else {
      const { dialect, plugins = [] } = config
      this.#executor = new QueryExecutor(dialect.createQueryCompiler(), dialect.createDriver(), plugins)
    }
  }

  selectFrom<T extends keyof DB & string>(table: T): SelectQueryBuilder<DB, T, {}> {
    return new SelectQueryBuilder<DB, T, {}>(this.#executor, freeze({ kind: 'SelectQueryNode', from: parseTable(table) }))
  }

  insertInto<T extends keyof DB & string>(table: T): InsertQueryBuilder<DB, T, InsertResult> {
    return new InsertQueryBuilder<DB, T, InsertResult>(this.#executor, freeze({ kind: 'InsertQueryNode', into: parseTable(table) }))
  }

  updateTable<T extends keyof DB & string>(table: T): UpdateQueryBuilder<DB, T, UpdateResult> {
    return new UpdateQueryBuilder<DB, T, UpdateResult>(this.#executor, freeze({ kind: 'UpdateQueryNode', table: parseTable(table) }))
  }

  deleteFrom<T extends keyof DB & string>(table: T): DeleteQueryBuilder<DB, T, DeleteResult> {
    return new DeleteQueryBuilder<DB, T, DeleteResult>(this.#executor, freeze({ kind: 'DeleteQueryNode', from: parseTable(table) }))
  }

  /** Returns a *new* Kysely instance; this one keeps working without the plugin. */
  withPlugin(plugin: KyselyPlugin): Kysely<DB> {
    return new Kysely<DB>(this.#executor.withPlugin(plugin))
  }

  /** Releases the driver's resources (closes the database). */
  destroy(): Promise<void> {
    return this.#executor.destroy()
  }
}
