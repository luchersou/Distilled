/**
 * `import` and `export`.
 */
import { group, ifBreak, indent, join, line, softline, type Doc } from '../../document/builders.ts'
import type { AstPath } from '../../common/ast-path.ts'
import { shouldPrintComma, type ParserOptions, type Print } from '../../options.ts'
import type { Node } from '../types.ts'
import { hasComment } from '../utils.ts'

/**
 * `a, * as b, { c, d as e }`. A single named import never breaks:
 * `import { aVeryLongName } from "..."` stays on one line, however long.
 */
function printSpecifiers(path: AstPath, options: ParserOptions, print: Print): Doc {
  const node = path.node
  const standalone: Doc[] = []
  const grouped: Doc[] = []
  path.each((specifierPath) => {
    const { type } = specifierPath.node
    ;(type === 'ImportDefaultSpecifier' || type === 'ImportNamespaceSpecifier' ? standalone : grouped).push(print())
  }, 'specifiers')
  const parts: Doc[] = [join(', ', standalone)]
  if (grouped.length > 0 || standalone.length === 0) {
    if (standalone.length > 0) parts.push(', ')
    const space = options.bracketSpacing ? ' ' : ''
    const canBreak = grouped.length > 1 || standalone.length > 0 || node.specifiers.some((s: Node) => hasComment(s))
    if (grouped.length === 0) parts.push('{}')
    else if (!canBreak) parts.push(['{', space, ...grouped, space, '}'])
    else {
      const spacing = options.bracketSpacing ? line : softline
      parts.push(group(['{', indent([spacing, join([',', line], grouped)]), ifBreak(shouldPrintComma(options) ? ',' : ''), spacing, '}']))
    }
  }
  return parts
}

export function printModule(path: AstPath, options: ParserOptions, print: Print): Doc {
  const node = path.node
  const semi = options.semi ? ';' : ''
  switch (node.type) {
    case 'ImportDeclaration':
      if (node.specifiers.length === 0) return ['import ', print('source'), semi]
      return ['import ', printSpecifiers(path, options, print), ' from ', print('source'), semi]
    case 'ExportNamedDeclaration':
      if (node.declaration) return ['export ', print('declaration')]
      return ['export ', printSpecifiers(path, options, print), node.source ? [' from ', print('source')] : '', semi]
    case 'ExportDefaultDeclaration':
      return ['export default ', print('declaration'), node.declaration.type === 'FunctionDeclaration' ? '' : semi]
    case 'ExportAllDeclaration':
      return ['export * ', node.exported ? ['as ', print('exported'), ' '] : '', 'from ', print('source'), semi]
    case 'ImportSpecifier':
      return node.imported.name === node.local.name ? print('local') : [print('imported'), ' as ', print('local')]
    case 'ExportSpecifier':
      return node.local.name === node.exported.name ? print('local') : [print('local'), ' as ', print('exported')]
    case 'ImportDefaultSpecifier':
      return print('local')
    case 'ImportNamespaceSpecifier':
      return ['* as ', print('local')]
  }
  throw new Error(`Unknown module node ${node.type}`)
}
