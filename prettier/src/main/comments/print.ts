/**
 * Printing attached comments around their nodes.
 *
 * Leading and trailing comments are printed by the main print function
 * around every node's doc, so node printers never see them. Dangling
 * comments are the node printer's job: only it knows where the inside of
 * `{}` or `()` is.
 *
 * A trailing `// comment` must stay at the end of its line, however the
 * code around it breaks: it becomes a `lineSuffix`, flushed at the next
 * newline, plus a `breakParent`, since nothing can follow it on that line.
 */
import type { AstPath } from '../../common/ast-path.ts'
import { breakParent, hardline, indent, join, line, lineSuffix, replaceEndOfLine, type Doc } from '../../document/builders.ts'
import type { Comment } from '../../language-js/types.ts'
import type { ParserOptions } from '../../options.ts'
import { hasNewline, isNextLineEmpty, isPreviousLineEmpty } from '../../utils/text.ts'

/** A JSDoc-style block, every line starting with `*`, is re-indented with the code. */
function isIndentableBlockComment(comment: Comment): boolean {
  const lines = `*${comment.value}*`.split('\n')
  return lines.length > 1 && lines.every((line) => line.trimStart()[0] === '*')
}

export function printComment(comment: Comment): Doc {
  comment.printed = true
  if (comment.type === 'CommentLine') return '//' + comment.value.trimEnd()
  if (isIndentableBlockComment(comment)) {
    const lines = comment.value.split('\n')
    const printed = lines.map((line, i) => (i === 0 ? line.trimEnd() : ' ' + (i < lines.length - 1 ? line.trim() : line.trimStart())))
    return ['/*', join(hardline, printed), '*/']
  }
  return ['/*', replaceEndOfLine(comment.value), '*/']
}

function printLeadingComment(comment: Comment, text: string): Doc {
  const parts: Doc[] = [printComment(comment)]
  if (comment.type === 'CommentBlock') {
    // `/* a */ b` stays on one line; a block comment on its own line keeps it.
    parts.push(hasNewline(text, comment.end) ? (hasNewline(text, comment.start, true) ? hardline : line) : ' ')
  } else {
    parts.push(hardline)
  }
  if (isNextLineEmpty(text, comment.end)) parts.push(hardline)
  return parts
}

function printTrailingComment(comment: Comment, text: string, previousHadLineSuffix: boolean): { doc: Doc; lineSuffix: boolean } {
  const printed = printComment(comment)
  if (hasNewline(text, comment.start, true) || (previousHadLineSuffix && comment.type === 'CommentLine')) {
    // A comment on its own line after the node, as at the end of a block: keep it on its own line.
    const blankLine = isPreviousLineEmpty(text, comment.start) ? hardline : ''
    return { doc: lineSuffix([hardline, blankLine, printed]), lineSuffix: true }
  }
  if (comment.type === 'CommentLine' || previousHadLineSuffix) {
    return { doc: [lineSuffix([' ', printed]), comment.type === 'CommentLine' ? breakParent : ''], lineSuffix: true }
  }
  return { doc: [' ', printed], lineSuffix: false }
}

/** The node's doc with its leading and trailing comments around it. */
export function printComments(path: AstPath, doc: Doc, options: ParserOptions): Doc {
  const comments = path.node.comments?.filter((comment) => !comment.printed && (comment.leading || comment.trailing))
  if (!comments?.length) return doc
  const leading: Doc[] = []
  const trailing: Doc[] = []
  let hadLineSuffix = false
  for (const comment of comments) {
    if (comment.leading) {
      leading.push(printLeadingComment(comment, options.originalText))
    } else {
      const printed = printTrailingComment(comment, options.originalText, hadLineSuffix)
      hadLineSuffix = printed.lineSuffix
      trailing.push(printed.doc)
    }
  }
  return [...leading, doc, ...trailing]
}

/** The comments inside an empty node. Indented on their own lines, unless `sameIndent`. */
export function printDanglingComments(path: AstPath, sameIndent = false): Doc {
  const comments = (path.node.comments ?? []).filter((comment) => !comment.leading && !comment.trailing && !comment.printed)
  if (comments.length === 0) return ''
  const doc = [join(hardline, comments.map(printComment)), comments.some((c) => c.type === 'CommentLine') ? breakParent : '']
  return sameIndent ? doc : indent([hardline, doc])
}

export function ensureAllCommentsPrinted(comments: Comment[]): void {
  for (const comment of comments) {
    if (!comment.printed) throw new Error(`Comment "${comment.value.trim()}" was not printed. Please report this error!`)
  }
}
