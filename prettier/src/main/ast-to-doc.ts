/**
 * From the tree to a Doc.
 *
 * The main print function is what every node printer receives as `print`.
 * Around each node's own doc it adds what no node printer should have to
 * think about: the parentheses its position requires, and its leading and
 * trailing comments. It also caches each node's doc: printers often print a
 * child twice (once normally, once to try another layout) and the doc of a
 * subtree must be the same object both times, so that groups in it are
 * shared.
 */
import { AstPath } from '../common/ast-path.ts'
import type { Doc } from '../document/builders.ts'
import { needsParens } from '../language-js/needs-parens.ts'
import { printEstree } from '../language-js/printer-estree.ts'
import type { Node } from '../language-js/types.ts'
import type { ParserOptions, Print, PrintArgs } from '../options.ts'
import { printComments } from './comments/print.ts'

export function printAstToDoc(ast: Node, options: ParserOptions): Doc {
  const cache = new Map<Node, Doc>()
  const path = new AstPath(ast)

  const printCurrent = (args?: PrintArgs): Doc => {
    const node = path.node
    if (node == null) return ''
    if (!args && cache.has(node)) return cache.get(node)!
    let doc = printEstree(path, options, mainPrint, args)
    if (needsParens(path)) doc = ['(', doc, ')']
    doc = printComments(path, doc, options)
    if (!args) cache.set(node, doc)
    return doc
  }

  const mainPrint: Print = (selector, args) => {
    if (selector === undefined) return printCurrent(args)
    return path.call(() => printCurrent(args), ...(Array.isArray(selector) ? selector : [selector]))
  }

  return mainPrint()
}
