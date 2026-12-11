/**
 * A doc as the builder calls that would make it: what `prettier
 * --debug-print-doc` shows. The best way to see why something broke where it did.
 */
import type { Doc } from './builders.ts'

export function printDocToDebug(doc: Doc): string {
  const ids = new Map<symbol, string>()
  const idName = (id: symbol) => {
    if (!ids.has(id)) ids.set(id, `${id.description ?? 'id'}-${ids.size + 1}`)
    return ids.get(id)!
  }
  const print = (doc: Doc): string => {
    if (typeof doc === 'string') return JSON.stringify(doc)
    if (Array.isArray(doc)) {
      // [hardlineWithoutBreakParent, breakParent] is what `hardline` is made of.
      const [first, second] = doc
      if (doc.length === 2 && typeof first === 'object' && !Array.isArray(first) && first.type === 'line' && first.hard) {
        if (typeof second === 'object' && !Array.isArray(second) && second.type === 'break-parent') {
          return first.literal ? 'literalline' : 'hardline'
        }
      }
      const parts = doc.filter((d) => d !== '').map(print)
      return parts.length === 1 ? parts[0]! : `[${parts.join(', ')}]`
    }
    switch (doc.type) {
      case 'line':
        return doc.literal ? 'literallineWithoutBreakParent' : doc.hard ? 'hardlineWithoutBreakParent' : doc.soft ? 'softline' : 'line'
      case 'break-parent':
        return 'breakParent'
      case 'line-suffix-boundary':
        return 'lineSuffixBoundary'
      case 'indent':
        return `indent(${print(doc.contents)})`
      case 'line-suffix':
        return `lineSuffix(${print(doc.contents)})`
      case 'fill':
        return `fill([${doc.parts.map(print).join(', ')}])`
      case 'indent-if-break':
        return `indentIfBreak(${print(doc.contents)}, { groupId: ${idName(doc.groupId)} })`
      case 'if-break': {
        const groupId = doc.groupId ? `, { groupId: ${idName(doc.groupId)} }` : ''
        return `ifBreak(${print(doc.breakContents)}, ${print(doc.flatContents)}${groupId})`
      }
      case 'group': {
        const options = [doc.break ? 'shouldBreak: true' : '', doc.id ? `id: ${idName(doc.id)}` : ''].filter(Boolean)
        const suffix = options.length ? `, { ${options.join(', ')} }` : ''
        if (doc.expandedStates) return `conditionalGroup([${doc.expandedStates.map(print).join(', ')}]${suffix})`
        return `group(${print(doc.contents)}${suffix})`
      }
    }
  }
  return print(doc)
}
