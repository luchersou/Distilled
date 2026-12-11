/**
 * Where parentheses go.
 *
 * The parser drops the parentheses it reads; the printer puts back exactly
 * those the tree requires in each position, plus a few that make mixed
 * operators easier to read. So `((a + b)) * c` prints as `(a + b) * c`, and
 * `a + (b * c)` as `a + b * c`.
 */
import type { AstPath } from '../common/ast-path.ts'
import type { Node } from './types.ts'
import { getLeftSide, getPrecedence, isBitwiseOperator, shouldFlatten } from './utils.ts'

/** `new (getClass())()`: a call inside the callee of `new` would take its arguments. */
function containsCall(node: Node): boolean {
  if (node.type === 'CallExpression') return true
  return node.type === 'MemberExpression' && containsCall(node.object)
}

/**
 * Is the node the first thing in a statement (or in an arrow's body),
 * reached only through left sides? `{` or `function` there would be read
 * as a block or a declaration.
 */
function startsStatement(path: AstPath, orArrowBody: boolean): boolean {
  for (let level = 0; ; level++) {
    const child = path.getNode(level)
    const parent = path.getNode(level + 1)
    if (!parent) return false
    if (parent.type === 'ExpressionStatement') return true
    if (parent.type === 'ArrowFunctionExpression') return orArrowBody && parent.body === child
    if (getLeftSide(parent) !== child) return false
  }
}

export function needsParens(path: AstPath): boolean {
  const { node, parent, key } = path
  if (!parent) return false
  const isCallee = (parent.type === 'CallExpression' || parent.type === 'NewExpression') && key === 'callee'
  const isObject = parent.type === 'MemberExpression' && key === 'object'
  const isTag = parent.type === 'TaggedTemplateExpression' && key === 'tag'

  // ({}).toString(), (function () {}).call(this), () => ({ a: 1 })
  if (node.type === 'ObjectExpression' && startsStatement(path, true)) return true
  if (node.type === 'FunctionExpression' && startsStatement(path, false)) return true
  // ({ a } = b): the pattern cannot take the parentheses alone.
  if (parent.type === 'ExpressionStatement') return node.type === 'AssignmentExpression' && node.left.type === 'ObjectPattern'
  if (parent.type === 'ArrowFunctionExpression' && key === 'body' && node.type === 'SequenceExpression') return false // the arrow printer adds them

  switch (node.type) {
    case 'UnaryExpression':
    case 'UpdateExpression':
    case 'AwaitExpression':
      if (parent.type === 'UnaryExpression') {
        // - -x and - --x would read as -- and ---
        return node.type !== 'AwaitExpression' && ['+', '-'].includes(parent.operator) && node.operator?.[0] === parent.operator
      }
      return isCallee || isObject || isTag || (parent.type === 'BinaryExpression' && parent.operator === '**' && key === 'left')

    case 'BinaryExpression':
    case 'LogicalExpression':
      switch (parent.type) {
        case 'UnaryExpression':
        case 'AwaitExpression':
          return true
        case 'BinaryExpression':
        case 'LogicalExpression': {
          const parentOperator = parent.operator
          const operator = node.operator
          const parentPrecedence = getPrecedence(parentOperator)
          const precedence = getPrecedence(operator)
          if ((operator === '??') !== (parentOperator === '??')) return true // required: ?? cannot mix with || and &&
          if (parentPrecedence > precedence) return true
          if (key === 'right' && parentPrecedence === precedence) return true
          if (parentPrecedence === precedence && !shouldFlatten(parentOperator, operator)) return true
          // Not required, but clearer: (a && b) || c, (a % b) + c, and mixed bitwise operators.
          if (parentOperator === '||' && operator === '&&') return true
          if (parentPrecedence < precedence && operator === '%') return parentOperator === '+' || parentOperator === '-'
          return isBitwiseOperator(parentOperator)
        }
        default:
          return isCallee || isObject || isTag
      }

    case 'ConditionalExpression':
      return (
        isCallee ||
        isObject ||
        isTag ||
        ['UnaryExpression', 'AwaitExpression', 'BinaryExpression', 'LogicalExpression'].includes(parent.type) ||
        (parent.type === 'ConditionalExpression' && key === 'test')
      )

    case 'FunctionExpression':
    case 'ArrowFunctionExpression':
      if (isCallee || isObject || isTag) return true
      return (
        node.type === 'ArrowFunctionExpression' &&
        (['UnaryExpression', 'AwaitExpression', 'BinaryExpression', 'LogicalExpression'].includes(parent.type) ||
          (parent.type === 'ConditionalExpression' && key === 'test'))
      )

    case 'AssignmentExpression':
      // Fine as a statement, in a chain `a = b = c`, or in a `for` head. Elsewhere,
      // parentheses say "yes, I meant to assign": while ((match = re.exec(s)))
      if (parent.type === 'AssignmentExpression' && key === 'right') return false
      if (parent.type === 'ForStatement' && (key === 'init' || key === 'update')) return false
      if (parent.type === 'SequenceExpression') return !['ForStatement', 'ExpressionStatement'].includes(path.grandparent?.type ?? '')
      return true

    case 'SequenceExpression':
      return !['ForStatement', 'SequenceExpression', 'ReturnStatement', 'ThrowStatement'].includes(parent.type)

    case 'NumericLiteral':
      return isObject && !parent.computed // (1).toString()

    case 'CallExpression':
    case 'MemberExpression':
      return parent.type === 'NewExpression' && key === 'callee' && containsCall(node)
  }
  return false
}
