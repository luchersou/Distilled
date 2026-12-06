/**
 * What every builder shares: it wraps one immutable AST and an executor, and
 * can compile or run that AST.
 *
 * A builder is just "an AST plus the type of the row it will produce". Each
 * method (`where`, `select`...) creates a *new* AST and wraps it in a *new*
 * builder; nothing here is ever mutated. That is why a partially built query
 * can be stored and safely reused as the base of several different queries.
 */
import type { QueryResult } from '../dialect/dialect.ts'
import type { RootOperationNode } from '../operation-node/nodes.ts'
import type { CompiledQuery } from '../query-compiler/query-compiler.ts'
import type { QueryExecutor } from '../query-executor/query-executor.ts'

export abstract class QueryBuilderBase<O, N extends RootOperationNode> {
  protected readonly executor: QueryExecutor
  protected readonly node: N

  constructor(executor: QueryExecutor, node: N) {
    this.executor = executor
    this.node = node
  }

  /** The raw AST, before plugins run. Mostly useful for learning and tests. */
  toOperationNode(): N {
    return this.node
  }

  /** Produces SQL + parameters without touching the database. */
  compile(): CompiledQuery<O> {
    return this.executor.compileQuery<O>(this.node)
  }

  async execute(): Promise<O[]> {
    const result = await this.executor.executeQuery<O>(this.compile())
    return this.toResultRows(result)
  }

  async executeTakeFirst(): Promise<O | undefined> {
    const [first] = await this.execute()
    return first
  }

  /**
   * SELECT (and anything with RETURNING) yields the rows themselves. INSERT,
   * UPDATE and DELETE without RETURNING override this to report counts.
   */
  protected toResultRows(result: QueryResult<O>): O[] {
    return [...result.rows]
  }
}
