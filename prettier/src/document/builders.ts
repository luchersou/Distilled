/**
 * The Doc: Prettier's intermediate representation.
 *
 * A language printer never decides where lines break. It describes the
 * layouts a piece of code *could* have, with a handful of commands, and the
 * doc printer (printer.ts) picks, group by group, one that fits in the print
 * width. This is Philip Wadler's "A prettier printer" (2003), which gave
 * Prettier its name, extended with what JavaScript needs.
 *
 * The central command is the group: "print everything in here on one line;
 * if that does not fit, turn every `line` directly in here into a newline".
 * Groups nest, and the printer tries the outermost first, so a long call
 * breaks its arguments before an argument breaks its own contents.
 */
export type Doc = string | Doc[] | DocCommand

export type DocCommand =
  | Group
  | Fill
  | Indent
  | Align
  | IfBreak
  | IndentIfBreak
  | Line
  | LineSuffix
  | LineSuffixBoundary
  | BreakParent

export interface Group {
  type: 'group'
  contents: Doc
  /** Set by `shouldBreak`, or by propagateBreaks when a hard line is inside. */
  break: boolean
  /** Lets an `ifBreak` or `indentIfBreak` elsewhere ask how this group was printed. */
  id?: symbol
  /** A conditionalGroup: the layouts to try in order. The first is `contents`. */
  expandedStates?: Doc[]
}

/** Text-like filling: as many items on a line as fit. Parts alternate content, separator, content... */
export interface Fill {
  type: 'fill'
  parts: Doc[]
}

export interface Indent {
  type: 'indent'
  contents: Doc
}

/** Indents by `n` spaces rather than one level: lines up a continuation with what is above it. */
export interface Align {
  type: 'align'
  contents: Doc
  n: number
}

/** One doc if the enclosing group (or the group `groupId`) breaks, another if it is flat. */
export interface IfBreak {
  type: 'if-break'
  breakContents: Doc
  flatContents: Doc
  groupId?: symbol
}

/** `indent(contents)` if the group `groupId` broke, `contents` as is otherwise. */
export interface IndentIfBreak {
  type: 'indent-if-break'
  contents: Doc
  groupId: symbol
}

/**
 * A place where the line may break. In a flat group a `line` is a space and
 * a `softline` nothing; in a broken group both are a newline plus the
 * current indentation. A hard line always breaks, and a literal line breaks
 * without indenting (for the inside of template literals and comments).
 */
export interface Line {
  type: 'line'
  soft?: boolean
  hard?: boolean
  literal?: boolean
}

/** Printed just before the next newline: how `// comments` stay at the end of their line. */
export interface LineSuffix {
  type: 'line-suffix'
  contents: Doc
}

/** Forces a newline here if a line suffix is waiting, so it cannot move past this point. */
export interface LineSuffixBoundary {
  type: 'line-suffix-boundary'
}

/** Breaks every group around it (propagateBreaks marks them before printing). */
export interface BreakParent {
  type: 'break-parent'
}

export interface GroupOptions {
  shouldBreak?: boolean
  id?: symbol
  expandedStates?: Doc[]
}

export function group(contents: Doc, options: GroupOptions = {}): Group {
  return {
    type: 'group',
    contents,
    break: Boolean(options.shouldBreak),
    ...(options.id && { id: options.id }),
    ...(options.expandedStates && { expandedStates: options.expandedStates }),
  }
}

/**
 * Tries each state in turn and prints the first that fits; the last is the
 * fallback. Used where a plain group cannot express the choice: hugging the
 * last argument of a call, or keeping a member chain on one line.
 */
export function conditionalGroup(states: Doc[], options: Omit<GroupOptions, 'expandedStates'> = {}): Group {
  return group(states[0]!, { ...options, expandedStates: states })
}

export const fill = (parts: Doc[]): Fill => ({ type: 'fill', parts })
export const indent = (contents: Doc): Indent => ({ type: 'indent', contents })
export const align = (n: number, contents: Doc): Align => ({ type: 'align', contents, n })

export function ifBreak(breakContents: Doc, flatContents: Doc = '', options: { groupId?: symbol } = {}): IfBreak {
  return { type: 'if-break', breakContents, flatContents, ...(options.groupId && { groupId: options.groupId }) }
}

export const indentIfBreak = (contents: Doc, options: { groupId: symbol }): IndentIfBreak => ({
  type: 'indent-if-break',
  contents,
  groupId: options.groupId,
})

export const lineSuffix = (contents: Doc): LineSuffix => ({ type: 'line-suffix', contents })
export const lineSuffixBoundary: LineSuffixBoundary = { type: 'line-suffix-boundary' }
export const breakParent: BreakParent = { type: 'break-parent' }

export const line: Line = { type: 'line' }
export const softline: Line = { type: 'line', soft: true }
export const hardlineWithoutBreakParent: Line = { type: 'line', hard: true }
export const literallineWithoutBreakParent: Line = { type: 'line', hard: true, literal: true }
/** A hard line also breaks its parents: a group with a newline inside cannot be flat. */
export const hardline: Doc = [hardlineWithoutBreakParent, breakParent]
export const literalline: Doc = [literallineWithoutBreakParent, breakParent]

export function join(separator: Doc, docs: Doc[]): Doc[] {
  const parts: Doc[] = []
  docs.forEach((doc, index) => {
    if (index > 0) parts.push(separator)
    parts.push(doc)
  })
  return parts
}

/** Text with newlines in it, as a doc: the printer must see each newline to keep track of the column. */
export const replaceEndOfLine = (text: string): Doc => (text.includes('\n') ? join(literalline, text.split('\n')) : text)
