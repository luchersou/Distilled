/**
 * Binary and logical expressions: `a + b`, `a && b`.
 *
 * A chain of the same precedence is flattened into one list, so that it
 * breaks at every operator or at none, the operator ending each line:
 *
 *   const isValid =
 *     user.age >= 18 &&
 *     user.country === "BR" &&
 *     !user.banned;
 *
 * How the chain is indented depends on where it sits: inside `if (...)` the
 * parentheses already indent it; after `return` or `=` the parent indents
 * it; anywhere else (an argument) the lines after the first are indented.
 */
import { group, indent, line, softline, type Doc } from '../../document/builders.ts'
import type { AstPath } from '../../common/ast-path.ts'
import { printComments } from '../../main/comments/print.ts'
import type { ParserOptions, Print } from '../../options.ts'
import { hasComment, isBinaryish, shouldFlatten, shouldInlineLogicalExpression } from '../utils.ts'

export function printBinaryish(path: AstPath, options: ParserOptions, print: Print): Doc {
  const { node, parent, grandparent, key } = path
  const isInsideParenthesis = ['IfStatement', 'WhileStatement', 'DoWhileStatement', 'SwitchStatement'].includes(parent!.type)
  const parts = printBinaryishExpressions(path, options, print, false, isInsideParenthesis)
  if (isInsideParenthesis) return parts

  // (a && b).c and !(a && b): break inside the parentheses.
  if ((parent!.type === 'CallExpression' && key === 'callee') || parent!.type === 'UnaryExpression' || (parent!.type === 'MemberExpression' && !parent!.computed)) {
    return group([indent([softline, ...parts]), softline])
  }

  const shouldNotIndent =
    parent!.type === 'ReturnStatement' ||
    parent!.type === 'ThrowStatement' ||
    (parent!.type === 'ArrowFunctionExpression' && key === 'body') ||
    (parent!.type === 'ForStatement' && key !== 'body') ||
    (parent!.type === 'ConditionalExpression' && !['ReturnStatement', 'ThrowStatement', 'CallExpression', 'NewExpression'].includes(grandparent!.type)) ||
    parent!.type === 'TemplateLiteral'
  const shouldIndentIfInlining = ['AssignmentExpression', 'VariableDeclarator', 'ObjectProperty'].includes(parent!.type)
  const samePrecedenceSubExpression = isBinaryish(node.left) && shouldFlatten(node.operator, node.left.operator)
  if (
    shouldNotIndent ||
    (shouldInlineLogicalExpression(node) && !samePrecedenceSubExpression) ||
    (!shouldInlineLogicalExpression(node) && shouldIndentIfInlining)
  ) {
    return group(parts)
  }
  // Indent everything after the first operand.
  const firstGroupIndex = parts.findIndex((part) => typeof part === 'object' && !Array.isArray(part) && part.type === 'group')
  const head = parts.slice(0, firstGroupIndex === -1 ? 1 : firstGroupIndex + 1)
  return group([...head, indent(parts.slice(head.length))])
}

/** The flat list `[a, " ", group(["&&", line, b]), " ", group(["&&", line, c])]` for a chain. */
function printBinaryishExpressions(path: AstPath, options: ParserOptions, print: Print, isNested: boolean, isInsideParenthesis: boolean): Doc[] {
  const { node, parent } = path
  // The left side continues the chain if it has the same precedence: (a && b) && c is a && b && c.
  const parts: Doc[] = shouldFlatten(node.operator, node.left.operator ?? '')
    ? path.call(() => printBinaryishExpressions(path, options, print, true, isInsideParenthesis), 'left')
    : [group(print('left'))]

  const right = shouldInlineLogicalExpression(node) ? [node.operator, ' ', print('right')] : [node.operator, line, print('right')]
  // A `// comment` after an operand forces the break there.
  const shouldBreak = hasComment(node.left, (comment) => Boolean(comment.trailing) && comment.type === 'CommentLine')
  // Only a chain's root is a group; inside it, the parts break together.
  const shouldGroup =
    shouldBreak ||
    (!(isInsideParenthesis && node.type === 'LogicalExpression') &&
      parent!.type !== node.type &&
      node.left.type !== node.type &&
      node.right.type !== node.type)
  parts.push(' ', shouldGroup ? group(right, { shouldBreak }) : right)

  // A flattened operand was not printed through `print`, so its comments are printed here.
  if (isNested && hasComment(node)) return [printComments(path, parts, options)]
  return parts
}
