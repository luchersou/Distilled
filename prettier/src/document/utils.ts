/**
 * Walking and rewriting docs.
 */
import type { Doc, DocCommand, Group } from './builders.ts'

const isCommand = <T extends DocCommand['type']>(doc: Doc, type: T): doc is Extract<DocCommand, { type: T }> =>
  typeof doc === 'object' && !Array.isArray(doc) && doc.type === type

function getChildren(doc: Doc, traverseConditionalGroups: boolean): Doc[] {
  if (typeof doc === 'string') return []
  if (Array.isArray(doc)) return doc
  switch (doc.type) {
    case 'group':
      return traverseConditionalGroups && doc.expandedStates ? doc.expandedStates : [doc.contents]
    case 'fill':
      return doc.parts
    case 'if-break':
      return [doc.breakContents, doc.flatContents]
    case 'indent':
    case 'align':
    case 'indent-if-break':
    case 'line-suffix':
      return [doc.contents]
    default:
      return []
  }
}

/** Depth-first. `onEnter` returning false skips the children; `onExit` runs either way. */
export function traverseDoc(
  doc: Doc,
  onEnter: (doc: Doc) => boolean | void,
  onExit?: (doc: Doc) => void,
  traverseConditionalGroups = false,
): void {
  if (onEnter(doc) !== false) {
    for (const child of getChildren(doc, traverseConditionalGroups)) {
      traverseDoc(child, onEnter, onExit, traverseConditionalGroups)
    }
  }
  onExit?.(doc)
}

/** True if printing this doc will certainly produce a newline. */
export function willBreak(doc: Doc): boolean {
  let found = false
  traverseDoc(doc, (d) => {
    if (found) return false
    if ((isCommand(d, 'group') && d.break) || (isCommand(d, 'line') && d.hard) || isCommand(d, 'break-parent')) {
      found = true
    }
    return !found
  })
  return found
}

/**
 * Marks every group that contains a hard line (a `breakParent`) as broken,
 * before printing. Without this, the printer would try a group flat, measure
 * up to the hard line, and call it a fit. A conditionalGroup is never marked:
 * its states are alternatives, and one of them may still fit.
 */
export function propagateBreaks(doc: Doc): void {
  const visited = new Set<Group>()
  const groupStack: Group[] = []
  const breakParentGroup = () => {
    const parent = groupStack.at(-1)
    if (parent && !parent.expandedStates && !parent.break) parent.break = true
  }
  traverseDoc(
    doc,
    (d) => {
      if (isCommand(d, 'break-parent')) breakParentGroup()
      if (isCommand(d, 'group')) {
        groupStack.push(d)
        if (visited.has(d)) return false
        visited.add(d)
      }
    },
    (d) => {
      if (isCommand(d, 'group') && groupStack.pop()!.break) breakParentGroup()
    },
    true,
  )
}

export function mapDoc(doc: Doc, fn: (doc: Doc) => Doc): Doc {
  if (typeof doc === 'string') return fn(doc)
  if (Array.isArray(doc)) return fn(doc.map((d) => mapDoc(d, fn)))
  switch (doc.type) {
    case 'group': {
      const expandedStates = doc.expandedStates?.map((state) => mapDoc(state, fn))
      return fn({ ...doc, contents: expandedStates ? expandedStates[0]! : mapDoc(doc.contents, fn), ...(expandedStates && { expandedStates }) })
    }
    case 'fill':
      return fn({ ...doc, parts: doc.parts.map((d) => mapDoc(d, fn)) })
    case 'if-break':
      return fn({ ...doc, breakContents: mapDoc(doc.breakContents, fn), flatContents: mapDoc(doc.flatContents, fn) })
    case 'indent':
    case 'align':
    case 'indent-if-break':
    case 'line-suffix':
      return fn({ ...doc, contents: mapDoc(doc.contents, fn) })
    default:
      return fn(doc)
  }
}

/** The doc printed flat for good: lines become spaces, if-breaks their flat side. */
export function removeLines(doc: Doc): Doc {
  return mapDoc(doc, (d) => {
    if (isCommand(d, 'line') && !d.hard) return d.soft ? '' : ' '
    if (isCommand(d, 'if-break')) return d.flatContents
    return d
  })
}
