/**
 * The pipeline every query goes through:
 *
 *   AST --plugins.transformQuery--> AST' --compiler--> SQL + parameters
 *       --driver--> rows --plugins.transformResult--> rows'
 *
 * Builders only produce ASTs; the executor is the one object that knows the
 * compiler, the driver and the plugins. Like the builders it is immutable:
 * `withPlugin` returns a new executor, so adding a plugin to one Kysely
 * instance never affects queries made through another.
 */
import type { DatabaseConnection, Driver, QueryResult } from '../dialect/dialect.ts'
import type { RootOperationNode } from '../operation-node/nodes.ts'
import type { KyselyPlugin, UnknownRow } from '../plugin/kysely-plugin.ts'
import type { CompiledQuery, QueryCompiler } from '../query-compiler/query-compiler.ts'

export class QueryExecutor {
  readonly #compiler: QueryCompiler
  readonly #driver: RuntimeDriver
  readonly #plugins: ReadonlyArray<KyselyPlugin>

  constructor(compiler: QueryCompiler, driver: Driver, plugins: ReadonlyArray<KyselyPlugin> = []) {
    this.#compiler = compiler
    // Executors derived via `withPlugin` must share one RuntimeDriver, so the
    // underlying driver is initialized (and destroyed) exactly once.
    this.#driver = driver instanceof RuntimeDriver ? driver : new RuntimeDriver(driver)
    this.#plugins = plugins
  }

  withPlugin(plugin: KyselyPlugin): QueryExecutor {
    return new QueryExecutor(this.#compiler, this.#driver, [...this.#plugins, plugin])
  }

  compileQuery<O>(node: RootOperationNode): CompiledQuery<O> {
    const transformed = this.#plugins.reduce(
      (current, plugin) => plugin.transformQuery({ node: current }),
      node,
    )
    return this.#compiler.compileQuery<O>(transformed)
  }

  async executeQuery<R>(compiledQuery: CompiledQuery): Promise<QueryResult<R>> {
    const connection = await this.#driver.acquireConnection()
    let result: QueryResult<UnknownRow>
    try {
      result = await connection.executeQuery<UnknownRow>(compiledQuery)
    } finally {
      await this.#driver.releaseConnection(connection)
    }

    for (const plugin of this.#plugins) {
      result = await plugin.transformResult({ result })
    }
    // The builder's types promised `R`; trusting the database to keep that
    // promise is the one unchecked step in the whole pipeline.
    return result as QueryResult<R>
  }

  async destroy(): Promise<void> {
    await this.#driver.destroy()
  }
}

/**
 * Wraps a user-facing Driver to add lazy, once-only initialization, so that
 * creating a `Kysely` instance never does I/O by itself.
 */
class RuntimeDriver implements Driver {
  readonly #driver: Driver
  #initPromise?: Promise<void>

  constructor(driver: Driver) {
    this.#driver = driver
  }

  init(): Promise<void> {
    this.#initPromise ??= this.#driver.init()
    return this.#initPromise
  }

  async acquireConnection(): Promise<DatabaseConnection> {
    await this.init()
    return this.#driver.acquireConnection()
  }

  releaseConnection(connection: DatabaseConnection): Promise<void> {
    return this.#driver.releaseConnection(connection)
  }

  async destroy(): Promise<void> {
    if (this.#initPromise) {
      await this.#initPromise
      await this.#driver.destroy()
      this.#initPromise = undefined
    }
  }
}
