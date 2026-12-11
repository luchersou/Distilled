/**
 * The arguments of a call, and Prettier's most recognizable trick: hugging.
 *
 * When the last argument is a function or an object, breaking *it* reads
 * better than breaking the argument list:
 *
 *   useEffect(() => {          rather than    useEffect(
 *     subscribe();                              () => {
 *   }, [id]);                                     subscribe();
 *                                               },
 *                                               [id],
 *                                             );
 *
 * A plain group cannot express that choice, so the arguments are printed
 * as a conditionalGroup of three layouts, tried in order:
 *
 *   1. everything flat, the last argument printed "expanded"
 *   2. the other arguments flat, the last one forced to break (hugged)
 *   3. one argument per line
 */
import {
  breakParent,
  conditionalGroup,
  group,
  hardline,
  ifBreak,
  indent,
  line,
  softline,
  type Doc,
} from '../../document/builders.ts'
import { willBreak } from '../../document/utils.ts'
import type { AstPath } from '../../common/ast-path.ts'
import { printDanglingComments } from '../../main/comments/print.ts'
import { shouldPrintComma, type ParserOptions, type Print } from '../../options.ts'
import type { Node } from '../types.ts'
import { hasComment, isConciselyPrintedArray, isFunction, isNextLineEmpty, isObjectOrPattern } from '../utils.ts'

/** Thrown while printing a hugged function whose parameters would break: hugging is abandoned. */
export class ArgExpansionBailout extends Error {}

export function printCallArguments(path: AstPath, options: ParserOptions, print: Print): Doc {
  const node = path.node
  const args: Node[] = node.arguments
  if (args.length === 0) return ['(', printDanglingComments(path, true), ')']

  // useEffect(() => { ... }, [a, b]): always hugged, never one argument per line.
  if (args.length === 2 && args[0]!.type === 'ArrowFunctionExpression' && args[0]!.params.length === 0 && args[0]!.body.type === 'BlockStatement') {
    const deps = args[1]!
    if (deps.type === 'ArrayExpression' && !deps.elements.some((element: Node | null) => element === null || hasComment(element))) {
      return ['(', print(['arguments', 0]), ', ', print(['arguments', 1]), ')']
    }
  }

  let anyArgEmptyLine = false
  const printedArguments = path.map((argPath, index) => {
    const parts: Doc[] = [print()]
    if (index === args.length - 1) return parts
    if (isNextLineEmpty(argPath.node, options)) {
      anyArgEmptyLine = true
      parts.push(',', hardline, hardline)
    } else {
      parts.push(',', line)
    }
    return parts
  }, 'arguments')

  const maybeTrailingComma = args.at(-1)!.type !== 'SpreadElement' && shouldPrintComma(options, 'all') ? ',' : ''
  const allArgsBrokenOut = () => group(['(', indent([line, ...printedArguments, maybeTrailingComma]), line, ')'], { shouldBreak: true })

  if (anyArgEmptyLine) return allArgsBrokenOut()

  const printExpanded = (index: number, flag: 'expandFirstArg' | 'expandLastArg') =>
    path.call(() => print(undefined, { [flag]: true }), 'arguments', index)

  if (shouldGroupFirst(args)) {
    // setTimeout(() => { ... }, 500)
    let expandedFirst: Doc
    try {
      expandedFirst = printExpanded(0, 'expandFirstArg')
    } catch (error) {
      if (error instanceof ArgExpansionBailout) return allArgsBrokenOut()
      throw error
    }
    if (printedArguments.slice(1).some(willBreak)) return allArgsBrokenOut()
    const rest = printedArguments.slice(1)
    return [
      willBreak(expandedFirst) ? breakParent : '',
      conditionalGroup([
        ['(', expandedFirst, ', ', ...rest, ')'],
        ['(', group(expandedFirst, { shouldBreak: true }), ', ', ...rest, ')'],
        allArgsBrokenOut(),
      ]),
    ]
  }

  if (shouldGroupLast(args)) {
    let expandedLast: Doc
    try {
      expandedLast = printExpanded(args.length - 1, 'expandLastArg')
    } catch (error) {
      if (error instanceof ArgExpansionBailout) return allArgsBrokenOut()
      throw error
    }
    const head = printedArguments.slice(0, -1)
    // If an earlier argument has to break, hugging the last one would look lopsided.
    if (head.some(willBreak)) return allArgsBrokenOut()
    return [
      printedArguments.some(willBreak) ? breakParent : '',
      conditionalGroup([
        ['(', ...head, expandedLast, ')'],
        ['(', ...head, group(expandedLast, { shouldBreak: true }), ')'],
        allArgsBrokenOut(),
      ]),
    ]
  }

  return group(['(', indent([softline, ...printedArguments]), ifBreak(maybeTrailingComma), softline, ')'], {
    shouldBreak: printedArguments.some(willBreak),
  })
}

/** Could this argument be hugged: does it have a body or contents to break open? */
function couldExpandArg(arg: Node, arrowChainRecursion = false): boolean {
  if (isObjectOrPattern(arg)) return arg.properties.length > 0 || hasComment(arg)
  if (arg.type === 'ArrayExpression') return arg.elements.length > 0 || hasComment(arg)
  if (arg.type === 'FunctionExpression') return true
  if (arg.type !== 'ArrowFunctionExpression') return false
  const { body } = arg
  return (
    body.type === 'BlockStatement' ||
    body.type === 'ObjectExpression' ||
    body.type === 'ArrayExpression' ||
    (body.type === 'ArrowFunctionExpression' && couldExpandArg(body, true)) ||
    (!arrowChainRecursion && (body.type === 'CallExpression' || body.type === 'ConditionalExpression'))
  )
}

function shouldGroupLast(args: Node[]): boolean {
  const last = args.at(-1)!
  const penultimate = args.at(-2)
  return (
    !hasComment(last) &&
    couldExpandArg(last) &&
    // foo(function () {}, function () {}) and foo({}, {}) are better one per line.
    (!penultimate || penultimate.type !== last.type) &&
    (args.length !== 2 || penultimate!.type !== 'ArrowFunctionExpression' || last.type !== 'ArrayExpression') &&
    !(args.length > 1 && last.type === 'ArrayExpression' && isConciselyPrintedArray(last))
  )
}

function shouldGroupFirst(args: Node[]): boolean {
  if (args.length !== 2) return false
  const [first, second] = args as [Node, Node]
  return (
    !hasComment(first) &&
    (first.type === 'FunctionExpression' || (first.type === 'ArrowFunctionExpression' && first.body.type === 'BlockStatement')) &&
    !isFunction(second) &&
    second.type !== 'ConditionalExpression' &&
    !couldExpandArg(second)
  )
}
