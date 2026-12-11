/**
 * Everything shaped like `left = right`: assignments, variable declarators,
 * object properties (`key: value`).
 *
 * Where to break is not obvious, so Prettier first picks a *layout* from the
 * shapes of both sides, then builds the doc for that layout:
 *
 *   break-after-operator   the right side goes to the next line, indented:
 *                            const isValid =
 *                              user.age >= 18 && user.country === "BR";
 *   never-break-after-operator   right after the operator, whatever happens:
 *                            templates, numbers, `require("...")`, short keys
 *   break-lhs              destructuring with many names breaks on the left:
 *                            const { a, b: renamed, c = 1 } = props
 *   fluid                  the default: stay on the line if the right side's
 *                          *first line* fits, else go to the next line.
 */
import {
  group,
  indent,
  indentIfBreak,
  line,
  lineSuffixBoundary,
  type Doc,
} from '../../document/builders.ts'
import type { AstPath } from '../../common/ast-path.ts'
import type { ParserOptions, Print } from '../../options.ts'
import type { Node } from '../types.ts'
import { isBinaryish, isMemberExpressionChain, shouldInlineLogicalExpression } from '../utils.ts'

type Layout = 'break-after-operator' | 'never-break-after-operator' | 'fluid' | 'break-lhs' | 'only-left'

export function printAssignment(path: AstPath, options: ParserOptions, print: Print, leftDoc: Doc, operator: string, rightKey: string): Doc {
  const layout = chooseLayout(path, options, leftDoc, rightKey)
  const rightDoc = layout === 'only-left' ? '' : print(rightKey)
  switch (layout) {
    case 'break-after-operator':
      return group([group(leftDoc), operator, group(indent([line, rightDoc]))])
    case 'never-break-after-operator':
      return group([group(leftDoc), operator, ' ', rightDoc])
    case 'break-lhs':
      return group([leftDoc, operator, ' ', group(rightDoc)])
    case 'fluid': {
      // The line after the operator is a group of its own. It stays flat if
      // what follows fits up to its first possible break (the printer
      // measures the rest of the line in break mode), and the right side is
      // indented only if that group broke.
      const groupId = Symbol('assignment')
      return group([group(leftDoc), operator, group(indent(line), { id: groupId }), lineSuffixBoundary, indentIfBreak(rightDoc, { groupId })])
    }
    case 'only-left':
      return leftDoc
  }
}

function chooseLayout(path: AstPath, options: ParserOptions, leftDoc: Doc, rightKey: string): Layout {
  const node = path.node
  const right: Node | null = node[rightKey]
  if (!right) return 'only-left'
  const isRequire = right.type === 'CallExpression' && right.callee.type === 'Identifier' && right.callee.name === 'require'
  if (options.parser === 'json' || isRequire) return 'never-break-after-operator'
  if (isComplexDestructuring(node)) return 'break-lhs'
  // Breaking after a short key gains almost nothing: `id:` then the value on the next line.
  const hasShortKey = node.type === 'ObjectProperty' && typeof leftDoc === 'string' && leftDoc.length < options.tabWidth + 3
  if (shouldBreakAfterOperator(right, hasShortKey)) return 'break-after-operator'
  if (hasShortKey || ['TemplateLiteral', 'TaggedTemplateExpression', 'BooleanLiteral', 'NumericLiteral'].includes(right.type)) {
    return 'never-break-after-operator'
  }
  return 'fluid'
}

function shouldBreakAfterOperator(right: Node, hasShortKey: boolean): boolean {
  if (isBinaryish(right) && !shouldInlineLogicalExpression(right)) return true
  if (right.type === 'SequenceExpression') return true
  if (right.type === 'ConditionalExpression') return isBinaryish(right.test) && !shouldInlineLogicalExpression(right.test)
  if (hasShortKey) return false
  let node = right
  while (node.type === 'UnaryExpression' || node.type === 'AwaitExpression') node = node.argument
  // A string or `a.b.c` cannot break inside: if it does not fit, the only place left is before it.
  return node.type === 'StringLiteral' || isMemberExpressionChain(node)
}

/** `const { a, b: renamed, c = 1 } = props`: more than two names, and not all of them plain. */
function isComplexDestructuring(node: Node): boolean {
  const left = node.type === 'VariableDeclarator' ? node.id : node.type === 'AssignmentExpression' ? node.left : null
  if (left?.type !== 'ObjectPattern' || left.properties.length <= 2) return false
  return left.properties.some((p: Node) => p.type === 'ObjectProperty' && (p.computed || !p.shorthand || p.value.type !== 'Identifier'))
}
