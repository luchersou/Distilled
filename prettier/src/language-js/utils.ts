/**
 * Questions the JavaScript printers ask about nodes.
 */
import type { ParserOptions } from '../options.ts'
import { isNextLineEmpty as isNextLineEmptyAfter } from '../utils/text.ts'
import type { Comment, Node } from './types.ts'

const PRECEDENCE = new Map<string, number>()
;[
  ['??'],
  ['||'],
  ['&&'],
  ['|'],
  ['^'],
  ['&'],
  ['==', '===', '!=', '!=='],
  ['<', '>', '<=', '>=', 'in', 'instanceof'],
  ['>>', '<<', '>>>'],
  ['+', '-'],
  ['*', '/', '%'],
  ['**'],
].forEach((operators, i) => operators.forEach((operator) => PRECEDENCE.set(operator, i + 1)))

/** 0 for anything that is not a binary operator. */
export const getPrecedence = (operator: string): number => PRECEDENCE.get(operator) ?? 0

const equalityOperators = new Set(['==', '===', '!=', '!=='])
const multiplicativeOperators = new Set(['*', '/', '%'])
const bitshiftOperators = new Set(['>>', '>>>', '<<'])

export const isBitwiseOperator = (operator: string) => bitshiftOperators.has(operator) || ['|', '^', '&'].includes(operator)

/**
 * Can `a OP1 b OP2 c` be printed as one flat chain, with no parentheses
 * around `a OP1 b`? Only for the same precedence, and not where the reader
 * could hesitate: `a * b % c` prints as `(a * b) % c`.
 */
export function shouldFlatten(parentOperator: string, nodeOperator: string): boolean {
  if (getPrecedence(nodeOperator) !== getPrecedence(parentOperator)) return false
  if (parentOperator === '**') return false
  if (equalityOperators.has(parentOperator) && equalityOperators.has(nodeOperator)) return false
  if ((nodeOperator === '%' && multiplicativeOperators.has(parentOperator)) || (parentOperator === '%' && multiplicativeOperators.has(nodeOperator))) {
    return false
  }
  if (nodeOperator !== parentOperator && multiplicativeOperators.has(nodeOperator) && multiplicativeOperators.has(parentOperator)) return false
  if (bitshiftOperators.has(parentOperator) && bitshiftOperators.has(nodeOperator)) return false
  return true
}

export const isBinaryish = (node: Node | null | undefined): boolean => node?.type === 'BinaryExpression' || node?.type === 'LogicalExpression'
export const isObjectOrPattern = (node: Node | null | undefined) => node?.type === 'ObjectExpression' || node?.type === 'ObjectPattern'
export const isArrayOrPattern = (node: Node | null | undefined) => node?.type === 'ArrayExpression' || node?.type === 'ArrayPattern'
export const isFunction = (node: Node | null | undefined) => node?.type === 'FunctionExpression' || node?.type === 'ArrowFunctionExpression'
export const isLiteral = (node: Node | null | undefined) => /^(?:String|Numeric|Boolean|Null|RegExp)Literal$/.test(node?.type ?? '')

export function hasComment(node: Node | null | undefined, filter?: (comment: Comment) => boolean): boolean {
  return Boolean(node?.comments?.some((comment) => !filter || filter(comment)))
}
export const isLineComment = (comment: Comment) => comment.type === 'CommentLine'

export const isNextLineEmpty = (node: Node, options: ParserOptions) => isNextLineEmptyAfter(options.originalText, node.end)

/** `a || {...}`: the object hugs the operator instead of going to the next line. */
export function shouldInlineLogicalExpression(node: Node): boolean {
  if (node.type !== 'LogicalExpression') return false
  return (node.right.type === 'ObjectExpression' && node.right.properties.length > 0) || (node.right.type === 'ArrayExpression' && node.right.elements.length > 0)
}

/** The node that starts this expression's text, as far as parentheses go: `a` in `a.b().c + d`. */
export function getLeftSide(node: Node): Node | null {
  switch (node.type) {
    case 'CallExpression':
      return node.callee
    case 'MemberExpression':
      return node.object
    case 'TaggedTemplateExpression':
      return node.tag
    case 'BinaryExpression':
    case 'LogicalExpression':
    case 'AssignmentExpression':
      return node.left
    case 'ConditionalExpression':
      return node.test
    case 'SequenceExpression':
      return node.expressions[0]
    case 'UpdateExpression':
      return node.prefix ? null : node.argument
    default:
      return null
  }
}

export function startsWithObject(node: Node): boolean {
  for (let current: Node | null = node; current; current = getLeftSide(current)) {
    if (isObjectOrPattern(current)) return true
  }
  return false
}

/**
 * An argument cheap enough that a chain of calls taking it can stay on one
 * line: `.filter(Boolean)`, `.slice(0, 3)`. An arrow with an expression
 * body is not: `promise.then((r) => r.json()).then(...)` gets one call per line.
 */
export function isSimpleCallArgument(node: Node, depth = 0): boolean {
  const isChildSimple = (child: Node) => isSimpleCallArgument(child, depth + 1)
  switch (node.type) {
    case 'RegExpLiteral':
      return node.pattern.length <= 5
    case 'StringLiteral':
    case 'NumericLiteral':
    case 'BooleanLiteral':
    case 'NullLiteral':
    case 'Identifier':
    case 'ThisExpression':
      return true
    case 'TemplateLiteral':
      return node.quasis.every((quasi: Node) => !quasi.value.raw.includes('\n')) && node.expressions.every(isChildSimple)
    case 'ObjectExpression':
      return node.properties.every((p: Node) => p.type === 'ObjectProperty' && !p.computed && (p.shorthand || isChildSimple(p.value)))
    case 'ArrayExpression':
      return node.elements.every((element: Node | null) => element === null || isChildSimple(element))
    case 'CallExpression':
    case 'NewExpression':
      return depth < 2 && isSimpleCallArgument(node.callee, depth) && node.arguments.every(isChildSimple)
    case 'MemberExpression':
      return isSimpleCallArgument(node.object, depth) && (!node.computed || isSimpleCallArgument(node.property, depth))
    case 'UnaryExpression':
      return ['!', '-', '+', '~'].includes(node.operator) && isSimpleCallArgument(node.argument, depth)
    case 'UpdateExpression':
      return isSimpleCallArgument(node.argument, depth)
    case 'FunctionExpression':
      return true
    case 'ArrowFunctionExpression':
      return node.body.type === 'BlockStatement'
    default:
      return false
  }
}

/** `a.b.c`: a chain of plain property accesses. */
export function isMemberExpressionChain(node: Node): boolean {
  if (node.type !== 'MemberExpression') return false
  return node.object.type === 'Identifier' || isMemberExpressionChain(node.object)
}

/** An array of numbers, printed as a fill: as many per line as fit. */
export function isConciselyPrintedArray(node: Node): boolean {
  return (
    node.elements.length > 1 &&
    node.elements.every(
      (element: Node | null) =>
        element &&
        (element.type === 'NumericLiteral' ||
          (element.type === 'UnaryExpression' && ['+', '-'].includes(element.operator) && element.argument.type === 'NumericLiteral' && !hasComment(element.argument))) &&
        !hasComment(element, (comment) => !comment.leading || comment.type === 'CommentLine'),
    )
  )
}
