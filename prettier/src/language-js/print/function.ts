/**
 * Functions, arrow functions and their parameters.
 */
import { group, ifBreak, indent, join, line, softline, type Doc } from '../../document/builders.ts'
import { removeLines, willBreak } from '../../document/utils.ts'
import type { AstPath } from '../../common/ast-path.ts'
import { printDanglingComments } from '../../main/comments/print.ts'
import { shouldPrintComma, type ParserOptions, type Print, type PrintArgs } from '../../options.ts'
import type { Node } from '../types.ts'
import { hasComment, startsWithObject } from '../utils.ts'
import { ArgExpansionBailout } from './call-arguments.ts'

export function printFunction(path: AstPath, options: ParserOptions, print: Print, args: PrintArgs = {}): Doc {
  const node = path.node
  return [
    node.async ? 'async ' : '',
    'function',
    node.generator ? '*' : '',
    ' ',
    node.id ? print('id') : '',
    group(printFunctionParams(path, options, print, args)),
    ' ',
    print('body'),
  ]
}

/** `async *name(params) { ... }` in an object. */
export function printMethod(path: AstPath, options: ParserOptions, print: Print, key: Doc): Doc {
  const node = path.node
  return [node.async ? 'async ' : '', node.generator ? '*' : '', key, group(printFunctionParams(path, options, print)), ' ', print('body')]
}

/** A lone destructured parameter is hugged: `function f({ a, b }) {` breaks inside the braces, not around them. */
export function shouldHugTheOnlyFunctionParameter(node: Node): boolean {
  if (node.params?.length !== 1) return false
  const [param] = node.params
  return !hasComment(param) && (param.type === 'ObjectPattern' || (param.type === 'AssignmentPattern' && param.left.type === 'ObjectPattern'))
}

export function printFunctionParams(path: AstPath, options: ParserOptions, print: Print, args: PrintArgs = {}): Doc {
  const node = path.node
  if (node.params.length === 0) return ['(', printDanglingComments(path, true), ')']
  if (shouldHugTheOnlyFunctionParameter(node)) return ['(', print(['params', 0]), ')']
  const printed = path.map(() => print(), 'params')
  if (args.expandLastArg || args.expandFirstArg) {
    // A hugged function keeps its parameters on one line; if they cannot be, hugging is off.
    if (printed.some(willBreak)) throw new ArgExpansionBailout()
    return group(removeLines(['(', join(', ', printed), ')']))
  }
  const hasRest = node.params.at(-1).type === 'RestElement'
  return ['(', indent([softline, join([',', line], printed)]), ifBreak(!hasRest && shouldPrintComma(options, 'all') ? ',' : ''), softline, ')']
}

export function printArrowFunction(path: AstPath, options: ParserOptions, print: Print, args: PrintArgs = {}): Doc {
  const node = path.node
  const parts: Doc[] = [node.async ? 'async ' : '']
  const [param] = node.params
  if (options.arrowParens === 'avoid' && node.params.length === 1 && param.type === 'Identifier' && !hasComment(param)) {
    parts.push(print(['params', 0]))
  } else {
    parts.push(group(printFunctionParams(path, options, print, args)))
  }
  parts.push(' =>')
  const body = print('body')

  // These bodies open on the arrow's line and break inside: () => {, () => ({, () => [.
  if (['BlockStatement', 'ObjectExpression', 'ArrayExpression', 'ArrowFunctionExpression'].includes(node.body.type)) {
    return group([...parts, ' ', body])
  }
  if (node.body.type === 'SequenceExpression') {
    return group([...parts, ' (', indent([softline, body]), softline, ')'])
  }
  // Otherwise the body may go to the next line, indented. A hugged last
  // argument then closes on its own line: `items.map((item) =>\n  f(item),\n)`.
  const shouldAddSoftLine = args.expandLastArg && !hasComment(node)
  const printTrailingComma = args.expandLastArg && shouldPrintComma(options, 'all')
  const shouldAddParens = node.body.type === 'ConditionalExpression' && !startsWithObject(node.body)
  return group([
    ...parts,
    group([
      indent([line, shouldAddParens ? ifBreak('', '(') : '', body, shouldAddParens ? ifBreak('', ')') : '']),
      shouldAddSoftLine ? [ifBreak(printTrailingComma ? ',' : ''), softline] : '',
    ]),
  ])
}
