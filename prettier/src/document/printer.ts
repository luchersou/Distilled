/**
 * The doc printer: from a Doc to a string, choosing where lines break.
 *
 * It walks the doc with an explicit stack of commands, each carrying an
 * indentation and a mode. In break mode a `line` is a newline; in flat mode
 * it is a space. When the printer meets a group in break mode, it asks
 * `fits`: would the group's contents, printed flat, fit in what is left of
 * the current line? If yes the group is printed flat, otherwise in break
 * mode, and the question is asked again for each group inside.
 *
 * The decision is greedy and looks ahead only up to the next possible line
 * break, which keeps the whole algorithm linear in the size of the doc.
 * There is no backtracking: once a group is printed, it stays printed.
 */
import { fill, hardlineWithoutBreakParent, indent, type Doc } from './builders.ts'
import { propagateBreaks } from './utils.ts'

type Mode = 'break' | 'flat'
const MODE_BREAK: Mode = 'break'
const MODE_FLAT: Mode = 'flat'

interface Indentation {
  value: string
  length: number
}

interface Command {
  ind: Indentation
  mode: Mode
  doc: Doc
}

export interface PrintDocOptions {
  printWidth: number
  tabWidth: number
  useTabs: boolean
}

function makeIndent(ind: Indentation, options: PrintDocOptions): Indentation {
  return {
    value: ind.value + (options.useTabs ? '\t' : ' '.repeat(options.tabWidth)),
    length: ind.length + options.tabWidth,
  }
}

const makeAlign = (ind: Indentation, n: number): Indentation => ({ value: ind.value + ' '.repeat(n), length: ind.length + n })

/** Removes trailing spaces and tabs from the output, before a newline. Returns how many. */
function trim(out: string[]): number {
  let count = 0
  while (out.length > 0) {
    const last = out.at(-1)!
    const trimmed = last.replace(/[\t ]+$/, '')
    count += last.length - trimmed.length
    if (trimmed.length > 0) {
      out[out.length - 1] = trimmed
      break
    }
    out.pop()
  }
  return count
}

/**
 * Would `next` fit in `width` columns? It reads `next` in its mode and, if
 * that runs out before the end of the line, goes on with the commands that
 * follow it on the stack (`restCommands`): text after a group counts
 * against it. The answer is yes as soon as a newline would be printed: a
 * line in break mode, or a hard line. So "fits" means "fits up to the next
 * line break". `mustBeFlat` (for fill) refuses any group that is already broken.
 */
function fits(
  next: Command,
  restCommands: Command[],
  width: number,
  hasLineSuffix: boolean,
  groupModeMap: Map<symbol, Mode>,
  mustBeFlat = false,
): boolean {
  if (width === Infinity) return true
  let restIdx = restCommands.length
  const cmds: { mode: Mode; doc: Doc }[] = [next]
  while (width >= 0) {
    if (cmds.length === 0) {
      if (restIdx === 0) return true
      cmds.push(restCommands[--restIdx]!)
      continue
    }
    const { mode, doc } = cmds.pop()!
    if (typeof doc === 'string') {
      width -= doc.length
      continue
    }
    if (Array.isArray(doc)) {
      for (let i = doc.length - 1; i >= 0; i--) cmds.push({ mode, doc: doc[i]! })
      continue
    }
    switch (doc.type) {
      case 'fill':
        for (let i = doc.parts.length - 1; i >= 0; i--) cmds.push({ mode, doc: doc.parts[i]! })
        break
      case 'indent':
      case 'align':
      case 'indent-if-break':
        cmds.push({ mode, doc: doc.contents })
        break
      case 'group': {
        if (mustBeFlat && doc.break) return false
        const groupMode = doc.break ? MODE_BREAK : mode
        const contents = doc.expandedStates && groupMode === MODE_BREAK ? doc.expandedStates.at(-1)! : doc.contents
        cmds.push({ mode: groupMode, doc: contents })
        break
      }
      case 'if-break': {
        const groupMode = doc.groupId ? (groupModeMap.get(doc.groupId) ?? MODE_FLAT) : mode
        cmds.push({ mode, doc: groupMode === MODE_BREAK ? doc.breakContents : doc.flatContents })
        break
      }
      case 'line':
        if (mode === MODE_BREAK || doc.hard) return true
        if (!doc.soft) width -= 1
        break
      case 'line-suffix':
        hasLineSuffix = true
        break
      case 'line-suffix-boundary':
        if (hasLineSuffix) return true
        break
    }
  }
  return false
}

export function printDocToString(doc: Doc, options: PrintDocOptions): string {
  propagateBreaks(doc)
  const width = options.printWidth
  const groupModeMap = new Map<symbol, Mode>()
  const cmds: Command[] = [{ ind: { value: '', length: 0 }, mode: MODE_BREAK, doc }]
  const out: string[] = []
  const lineSuffixes: Command[] = []
  let pos = 0
  // After a hard line inside a flat group, the rest of that group must be measured again.
  let shouldRemeasure = false

  while (cmds.length > 0) {
    const { ind, mode, doc } = cmds.pop()!
    if (typeof doc === 'string') {
      out.push(doc)
      pos += doc.length
    } else if (Array.isArray(doc)) {
      for (let i = doc.length - 1; i >= 0; i--) cmds.push({ ind, mode, doc: doc[i]! })
    } else {
      switch (doc.type) {
        case 'indent':
          cmds.push({ ind: makeIndent(ind, options), mode, doc: doc.contents })
          break
        case 'align':
          cmds.push({ ind: makeAlign(ind, doc.n), mode, doc: doc.contents })
          break

        case 'group':
          if (mode === MODE_FLAT && !shouldRemeasure) {
            // Inside a flat group everything is flat, unless it was broken by force.
            cmds.push({ ind, mode: doc.break ? MODE_BREAK : MODE_FLAT, doc: doc.contents })
          } else {
            shouldRemeasure = false
            const next: Command = { ind, mode: MODE_FLAT, doc: doc.contents }
            const rem = width - pos
            const hasLineSuffix = lineSuffixes.length > 0
            if (!doc.break && fits(next, cmds, rem, hasLineSuffix, groupModeMap)) {
              cmds.push(next)
            } else if (doc.expandedStates) {
              // A conditionalGroup: the first state that fits flat (up to its
              // first forced break) wins; if none does, the last one, broken.
              const mostExpanded = doc.expandedStates.at(-1)!
              if (doc.break) {
                cmds.push({ ind, mode: MODE_BREAK, doc: mostExpanded })
              } else {
                const state = doc.expandedStates
                  .slice(1)
                  .map((state): Command => ({ ind, mode: MODE_FLAT, doc: state }))
                  .find((cmd) => fits(cmd, cmds, rem, hasLineSuffix, groupModeMap))
                cmds.push(state ?? { ind, mode: MODE_BREAK, doc: mostExpanded })
              }
            } else {
              cmds.push({ ind, mode: MODE_BREAK, doc: doc.contents })
            }
          }
          if (doc.id) groupModeMap.set(doc.id, cmds.at(-1)!.mode)
          break

        case 'fill': {
          // Decide one separator at a time: break it only if the content after it does not fit.
          const rem = width - pos
          const [content, whitespace, ...rest] = doc.parts
          if (content === undefined) break
          const contentFlat: Command = { ind, mode: MODE_FLAT, doc: content }
          const contentBreak: Command = { ind, mode: MODE_BREAK, doc: content }
          const contentFits = fits(contentFlat, [], rem, lineSuffixes.length > 0, groupModeMap, true)
          if (whitespace === undefined) {
            cmds.push(contentFits ? contentFlat : contentBreak)
            break
          }
          const whitespaceFlat: Command = { ind, mode: MODE_FLAT, doc: whitespace }
          const whitespaceBreak: Command = { ind, mode: MODE_BREAK, doc: whitespace }
          if (rest.length === 0) {
            cmds.push(...(contentFits ? [whitespaceFlat, contentFlat] : [whitespaceBreak, contentBreak]))
            break
          }
          const remaining: Command = { ind, mode, doc: fill(rest) }
          const pairFlat: Command = { ind, mode: MODE_FLAT, doc: [content, whitespace, rest[0]!] }
          if (fits(pairFlat, [], rem, lineSuffixes.length > 0, groupModeMap, true)) {
            cmds.push(remaining, whitespaceFlat, contentFlat)
          } else if (contentFits) {
            cmds.push(remaining, whitespaceBreak, contentFlat)
          } else {
            cmds.push(remaining, whitespaceBreak, contentBreak)
          }
          break
        }

        case 'if-break':
        case 'indent-if-break': {
          const groupMode = doc.groupId ? groupModeMap.get(doc.groupId) : mode
          if (doc.type === 'if-break') {
            const contents = groupMode === MODE_BREAK ? doc.breakContents : doc.flatContents
            cmds.push({ ind, mode, doc: contents })
          } else {
            cmds.push({ ind, mode, doc: groupMode === MODE_BREAK ? indent(doc.contents) : doc.contents })
          }
          break
        }

        case 'line-suffix':
          lineSuffixes.push({ ind, mode, doc: doc.contents })
          break

        case 'line-suffix-boundary':
          if (lineSuffixes.length > 0) cmds.push({ ind, mode, doc: hardlineWithoutBreakParent })
          break

        case 'line':
          if (mode === MODE_FLAT && !doc.hard) {
            if (!doc.soft) {
              out.push(' ')
              pos += 1
            }
            break
          }
          if (mode === MODE_FLAT) shouldRemeasure = true
          if (lineSuffixes.length > 0) {
            // Print the pending suffixes (trailing comments) first, then this line again.
            cmds.push({ ind, mode, doc }, ...lineSuffixes.reverse())
            lineSuffixes.length = 0
          } else if (doc.literal) {
            out.push('\n')
            pos = 0
          } else {
            trim(out)
            out.push('\n' + ind.value)
            pos = ind.length
          }
          break

        case 'break-parent':
          break
      }
    }
    if (cmds.length === 0 && lineSuffixes.length > 0) {
      cmds.push(...lineSuffixes.reverse())
      lineSuffixes.length = 0
    }
  }
  return out.join('')
}
