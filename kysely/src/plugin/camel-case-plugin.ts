/**
 * Lets TypeScript code use camelCase while the database uses snake_case.
 *
 * The `Database` interface is written in camelCase (`firstName`), and the
 * plugin works at both ends of the pipeline:
 *
 *   query:  every IdentifierNode in the AST  firstName  -> first_name
 *   result: every key of every returned row  first_name -> firstName
 *
 * Note how little code this takes. Because tables, columns and aliases all
 * end up as IdentifierNodes, overriding one transformer hook covers all of
 * them, and values (which are ValueNodes) are never touched by mistake.
 */
import type { QueryResult } from '../dialect/dialect.ts'
import type { IdentifierNode, RootOperationNode } from '../operation-node/nodes.ts'
import { OperationNodeTransformer } from '../operation-node/transformer.ts'
import { parseIdentifier } from '../parser.ts'
import type { KyselyPlugin, UnknownRow } from './kysely-plugin.ts'

export function toSnakeCase(name: string): string {
  return name.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`)
}

export function toCamelCase(name: string): string {
  return name.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase())
}

class SnakeCaseTransformer extends OperationNodeTransformer {
  protected override transformIdentifier(node: IdentifierNode): IdentifierNode {
    return parseIdentifier(toSnakeCase(node.name))
  }
}

export class CamelCasePlugin implements KyselyPlugin {
  readonly #transformer = new SnakeCaseTransformer()

  transformQuery({ node }: { node: RootOperationNode }): RootOperationNode {
    return this.#transformer.transformNode(node)
  }

  async transformResult({ result }: { result: QueryResult<UnknownRow> }): Promise<QueryResult<UnknownRow>> {
    const rows = result.rows.map((row) =>
      Object.fromEntries(Object.entries(row).map(([key, value]) => [toCamelCase(key), value])),
    )
    return { ...result, rows }
  }
}
