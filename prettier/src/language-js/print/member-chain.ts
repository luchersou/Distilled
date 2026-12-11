/**
 * Calls, and chains of them: `promise.then(...).catch(...)`.
 *
 * The tree of `a.b().c().d()` is nested inside out, (((a.b)()).c)()...; to
 * print it as a chain, Prettier flattens it back into the order it is read,
 * then cuts it into groups, one per `.name(...)`:
 *
 *   [z] [.object({ name: z.string() })] [.strict()] [.optional()]
 *
 * The first group is the head (the base, plus what reads as one name with
 * it: `this.server`, `Object.keys`). The chain is printed one way or the
 * other, never half-broken:
 *
 *   oneLine:   z.object({ name: z.string() }).strict().optional()
 *   expanded:  z
 *                .object({ name: z.string() })
 *                .strict()
 *                .optional()
 *
 * A short chain (`a.b()`, or `this.a.b()`, whose head merges) is a plain
 * group. A longer one goes expanded when it has more than two calls and one
 * takes a non-trivial argument (a function with an expression body, a call
 * with calls inside): "fluent" code reads one step per line. Otherwise it
 * gets one line if that fits.
 */
import { breakParent, conditionalGroup, group, hardline, indent, join, softline, type Doc } from '../../document/builders.ts'
import { willBreak } from '../../document/utils.ts'
import type { AstPath } from '../../common/ast-path.ts'
import { printComments } from '../../main/comments/print.ts'
import type { ParserOptions, Print } from '../../options.ts'
import type { Node } from '../types.ts'
import { hasComment, isLiteral, isSimpleCallArgument } from '../utils.ts'
import { printCallArguments } from './call-arguments.ts'

interface PrintedNode {
  node: Node
  printed: Doc
}

export function printCallExpression(path: AstPath, options: ParserOptions, print: Print): Doc {
  const node = path.node
  if (node.type === 'NewExpression') return ['new ', print('callee'), printCallArguments(path, options, print)]
  if (node.callee.type === 'MemberExpression') return printMemberChain(path, options, print)
  return [print('callee'), node.optional ? '?.' : '', printCallArguments(path, options, print)]
}

/** `.name`, `?.name`, `[key]`. */
export function printMemberLookup(path: AstPath, print: Print): Doc {
  const node = path.node
  const optional = node.optional ? '?.' : ''
  if (!node.computed) return [optional || '.', print('property')]
  if (isLiteral(node.property)) return [optional, '[', print('property'), ']']
  return group([optional, '[', indent([softline, print('property')]), softline, ']'])
}

function printMemberChain(path: AstPath, options: ParserOptions, print: Print): Doc {
  const { parent } = path
  // 1. Flatten: walk down the callees and objects, collecting each step's own doc.
  const printedNodes: PrintedNode[] = []
  const printCall = (callPath: AstPath): Doc => [callPath.node.optional ? '?.' : '', printCallArguments(callPath, options, print)]
  const flatten = (stepPath: AstPath): void => {
    const step = stepPath.node
    if (step.type === 'CallExpression' && (step.callee.type === 'MemberExpression' || step.callee.type === 'CallExpression')) {
      printedNodes.unshift({ node: step, printed: printComments(stepPath, printCall(stepPath), options) })
      stepPath.call(flatten, 'callee')
    } else if (step.type === 'MemberExpression') {
      printedNodes.unshift({ node: step, printed: printComments(stepPath, printMemberLookup(stepPath, print), options) })
      stepPath.call(flatten, 'object')
    } else {
      printedNodes.unshift({ node: step, printed: print() })
    }
  }
  printedNodes.unshift({ node: path.node, printed: printCall(path) })
  path.call(flatten, 'callee')

  // 2. The head: the base, any calls or `[0]` right after it, and leading
  //    property accesses that are not followed by a call (`this.items.map(...)`).
  const isCall = (node: Node) => node.type === 'CallExpression'
  const isMember = (node: Node) => node.type === 'MemberExpression'
  let i = 1
  while (i < printedNodes.length && (isCall(printedNodes[i]!.node) || (printedNodes[i]!.node.computed && isLiteral(printedNodes[i]!.node.property)))) i++
  if (!isCall(printedNodes[0]!.node)) {
    while (i + 1 < printedNodes.length && isMember(printedNodes[i]!.node) && isMember(printedNodes[i + 1]!.node)) i++
  }
  const groups: PrintedNode[][] = [printedNodes.slice(0, i)]

  // 3. The rest: a new group starts at each property access after a call.
  let current: PrintedNode[] = []
  let hasSeenCall = false
  for (; i < printedNodes.length; i++) {
    const printedNode = printedNodes[i]!
    if (hasSeenCall && isMember(printedNode.node)) {
      groups.push(current)
      current = []
      hasSeenCall = false
    }
    if (isCall(printedNode.node)) hasSeenCall = true
    current.push(printedNode)
    if (printedNode.node.comments?.some((comment) => comment.trailing)) {
      groups.push(current)
      current = []
      hasSeenCall = false
    }
  }
  if (current.length > 0) groups.push(current)

  // 4. Keep a short or capitalized head on the first line: `z.object()`, `this.save()`, `$.get()`.
  const isFactory = (name: string) => /^[A-Z]|^[$_]+$/.test(name)
  const isShort = (name: string) => name.length <= options.tabWidth
  const shouldNotWrap = () => {
    const head = groups[0]!
    const hasComputed = groups[1]?.[0]?.node.computed && isLiteral(groups[1][0].node.property)
    if (head.length === 1) {
      const first = head[0]!.node
      return (
        first.type === 'ThisExpression' ||
        (first.type === 'Identifier' && (isFactory(first.name) || (parent!.type === 'ExpressionStatement' && isShort(first.name)) || hasComputed))
      )
    }
    const last = head.at(-1)!.node
    return isMember(last) && last.property.type === 'Identifier' && (isFactory(last.property.name) || hasComputed)
  }
  const shouldMerge = groups.length >= 2 && groups[1]!.length > 0 && shouldNotWrap()

  const printGroup = (printedGroup: PrintedNode[]): Doc => printedGroup.map((tuple) => tuple.printed)
  const printedGroups = groups.map(printGroup)
  const oneLine = printedGroups
  const cutoff = shouldMerge ? 3 : 2
  const hasCommentInChain = printedNodes.slice(1).some((tuple) => hasComment(tuple.node))
  if (groups.length <= cutoff && !hasCommentInChain) return group(oneLine)

  const rest = groups.slice(shouldMerge ? 2 : 1)
  const expanded = [
    printGroup(groups[0]!),
    shouldMerge ? printGroup(groups[1]!) : '',
    indent(group([hardline, join(hardline, rest.map(printGroup))])),
  ]

  const callExpressions = printedNodes.map((tuple) => tuple.node).filter(isCall)
  if (
    hasCommentInChain ||
    (callExpressions.length > 2 && callExpressions.some((call) => !call.arguments.every((arg: Node) => isSimpleCallArgument(arg)))) ||
    printedGroups.slice(0, -1).some(willBreak)
  ) {
    return group(expanded)
  }
  // Otherwise: one line if it fits (up to the first forced break), else expanded.
  return [willBreak(oneLine) ? breakParent : '', conditionalGroup([oneLine, expanded])]
}
