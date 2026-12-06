import type { QueryResult } from '../dialect/dialect.ts'
import type { RootOperationNode } from '../operation-node/nodes.ts'

export type UnknownRow = Record<string, unknown>

/**
 * A plugin hooks into both ends of a query's life:
 *
 *  - `transformQuery` gets the AST before compilation and returns a new one.
 *    Working on the tree, not on SQL text, is what makes plugins reliable: a
 *    plugin can rename every column without parsing (and mis-parsing) SQL.
 *  - `transformResult` gets the rows the driver returned and can reshape them.
 */
export interface KyselyPlugin {
  transformQuery(args: { node: RootOperationNode }): RootOperationNode
  transformResult(args: { result: QueryResult<UnknownRow> }): Promise<QueryResult<UnknownRow>>
}
