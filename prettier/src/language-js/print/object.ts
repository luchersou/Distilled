/**
 * Objects and arrays (and the patterns that look like them).
 */
import { fill, group, hardline, ifBreak, indent, line, softline, type Doc } from '../../document/builders.ts'
import type { AstPath } from '../../common/ast-path.ts'
import { printDanglingComments } from '../../main/comments/print.ts'
import { shouldPrintComma, type ParserOptions, type Print } from '../../options.ts'
import { hasNewlineInRange } from '../../utils/text.ts'
import type { Node } from '../types.ts'
import { hasComment, isConciselyPrintedArray, isNextLineEmpty } from '../utils.ts'
import { shouldHugTheOnlyFunctionParameter } from './function.ts'

/**
 * `{ a, b }` if it fits, one property per line otherwise. One piece of the
 * input's formatting is kept on purpose: if there is a newline between `{`
 * and the first key, the object stays expanded even if it would fit. That
 * is how you tell Prettier an object should be multi-line: write it so.
 * (Patterns, `const { a, b } = x`, do not get this; instead, a pattern
 * with a nested object pattern always breaks.)
 */
export function printObject(path: AstPath, options: ParserOptions, print: Print): Doc {
  const node = path.node
  const { parent } = path
  if (node.properties.length === 0) {
    const dangling = printDanglingComments(path)
    return dangling ? group(['{', dangling, softline, '}']) : '{}'
  }

  let separator: Doc[] = []
  const properties = path.map((propertyPath) => {
    const printed = [...separator, group(print())]
    separator = [',', line]
    if (isNextLineEmpty(propertyPath.node, options)) separator.push(hardline)
    return printed
  }, 'properties')

  const lastIsRest = node.properties.at(-1).type === 'RestElement'
  const spacing = options.bracketSpacing ? line : softline
  const content = ['{', indent([spacing, ...properties]), ifBreak(!lastIsRest && shouldPrintComma(options) ? ',' : ''), spacing, '}']

  // The only parameter, hugged: its lines belong to the parameter list's group.
  if (node.type === 'ObjectPattern' && parent && shouldHugTheOnlyFunctionParameter(parent) && path.key === 'params') return content

  const shouldBreak =
    (node.type === 'ObjectExpression' && hasNewlineInRange(options.originalText, node.start, node.properties[0].start)) ||
    // const { a: { b } } = c: a nested pattern always breaks the outer one.
    (node.type === 'ObjectPattern' &&
      path.key !== 'params' &&
      node.properties.some((property: Node) => property.value?.type === 'ObjectPattern' && property.value.properties.length > 0))
  return group(content, { shouldBreak })
}

/** The key of `key: value`: unquoted where JavaScript allows it, `"a": 1` → `a: 1`. */
export function printPropertyKey(path: AstPath, options: ParserOptions, print: Print): Doc {
  const node = path.node
  if (node.computed) return ['[', print('key'), ']']
  const key = node.key
  if (options.parser !== 'json' && key.type === 'StringLiteral' && /^[A-Za-z_$][\w$]*$/.test(key.value) && !hasComment(key)) {
    return key.value
  }
  return print('key')
}

/**
 * `[1, 2, 3]` if it fits, one element per line otherwise. Two exceptions:
 * an array of numbers fills the lines like text, and an array of objects
 * (or arrays) with more than one entry each always breaks: it is a table.
 */
export function printArray(path: AstPath, options: ParserOptions, print: Print): Doc {
  const node = path.node
  const elements: (Node | null)[] = node.elements
  if (elements.length === 0) {
    const dangling = printDanglingComments(path)
    return dangling ? group(['[', dangling, softline, ']']) : '[]'
  }

  const isTable =
    elements.length > 1 &&
    elements.every(
      (element, i) =>
        (element?.type === 'ObjectExpression' || element?.type === 'ArrayExpression') &&
        (element.properties ?? element.elements).length > 1 &&
        (i === elements.length - 1 || elements[i + 1]?.type === element.type),
    )
  const last = elements.at(-1)
  const canHaveTrailingComma = last?.type !== 'RestElement' && shouldPrintComma(options)
  const groupId = Symbol('array')
  const concise = isConciselyPrintedArray(node)
  // `[a, ,]`: a hole at the end needs its comma, or it is not there.
  const trailingComma = last === null ? ',' : !canHaveTrailingComma ? '' : concise ? ifBreak(',', '', { groupId }) : ifBreak(',')

  const items: Doc[] = []
  path.each((elementPath, i) => {
    const isLast = i === elements.length - 1
    const printed = elementPath.node ? print() : ''
    if (concise) {
      items.push([printed, isLast ? trailingComma : ','])
      if (!isLast) items.push(isNextLineEmpty(elementPath.node, options) ? [hardline, hardline] : line)
    } else {
      items.push(group(printed))
      if (!isLast) items.push([',', line, elementPath.node && isNextLineEmpty(elementPath.node, options) ? softline : ''])
    }
  }, 'elements')

  return group(['[', indent([softline, concise ? fill(items) : [items, trailingComma]]), softline, ']'], { shouldBreak: isTable, id: groupId })
}
