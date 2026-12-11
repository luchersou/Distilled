/**
 * Source text to tokens, with the comments set aside.
 *
 * Prettier does not parse JavaScript itself: it calls Babel (or TypeScript,
 * Flow, Acorn, Espree...). What a formatter needs from a parser is more
 * than a compiler does: the exact position of every node, to find blank
 * lines and to decide where comments go, and every comment, which a
 * compiler throws away. Comments come out in a separate list, like Babel's
 * `ast.comments`, and are attached to nodes after parsing.
 */
import type { Comment } from './types.ts'

export interface Token {
  type: 'name' | 'num' | 'string' | 'template' | 'regex' | 'punct' | 'eof'
  value: string
  start: number
  end: number
  /** A line break before this token: automatic semicolon insertion depends on it. */
  newlineBefore: boolean
  /** For template chunks: the last one ends with a backtick, the others with `${`. */
  tail?: boolean
}

const PUNCTUATORS = [
  '>>>=', '...', '===', '!==', '**=', '<<=', '>>=', '>>>', '&&=', '||=', '??=',
  '=>', '==', '!=', '<=', '>=', '&&', '||', '??', '?.', '++', '--', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '**', '<<', '>>',
  ...'{}()[];,<>+-*/%&|^!~?:=.',
]
const NUMBER = /^(?:0[xXoObB][\da-fA-F_]+n?|(?:\d[\d_]*\.?[\d_]*|\.\d[\d_]*)(?:[eE][+-]?\d+)?n?)/
/** After these words an expression starts, so a `/` begins a regular expression, not a division. */
const KEYWORDS_BEFORE_EXPRESSION = new Set(['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'await', 'yield'])

export function syntaxError(message: string, text: string, offset: number): SyntaxError {
  const lines = text.slice(0, offset).split('\n')
  return new SyntaxError(`${message} (${lines.length}:${lines.at(-1)!.length + 1})`)
}

export function tokenize(text: string): { tokens: Token[]; comments: Comment[] } {
  const tokens: Token[] = []
  const comments: Comment[] = []
  // Open `{` and `${`, to know whether a `}` closes a block or resumes a template.
  const braces: string[] = []
  let i = 0
  let newlineBefore = false

  const push = (type: Token['type'], start: number, tail?: boolean) => {
    tokens.push({ type, value: text.slice(start, i), start, end: i, newlineBefore, ...(tail !== undefined && { tail }) })
    newlineBefore = false
  }
  const regexAllowed = () => {
    const previous = tokens.at(-1)
    if (!previous) return true
    if (previous.type === 'name') return KEYWORDS_BEFORE_EXPRESSION.has(previous.value)
    if (previous.type === 'punct') return !')]}'.includes(previous.value)
    return previous.type === 'template' && !previous.tail
  }
  /** Reads template text up to the closing backtick or the next `${`. */
  const readTemplateChunk = (start: number) => {
    for (;;) {
      if (i >= text.length) throw syntaxError('Unterminated template', text, start)
      if (text[i] === '\\') i += 2
      else if (text[i] === '`') {
        i++
        return true
      } else if (text.startsWith('${', i)) {
        i += 2
        braces.push('${')
        return false
      } else i++
    }
  }

  while (i < text.length) {
    const ch = text[i]!
    const start = i
    if (ch === '\n') {
      newlineBefore = true
      i++
    } else if (/\s/.test(ch)) {
      i++
    } else if (text.startsWith('//', i)) {
      i = text.indexOf('\n', i)
      if (i === -1) i = text.length
      comments.push({ type: 'CommentLine', value: text.slice(start + 2, i), start, end: i })
    } else if (text.startsWith('/*', i)) {
      const end = text.indexOf('*/', i + 2)
      if (end === -1) throw syntaxError('Unterminated comment', text, start)
      i = end + 2
      if (text.slice(start, i).includes('\n')) newlineBefore = true
      comments.push({ type: 'CommentBlock', value: text.slice(start + 2, end), start, end: i })
    } else if (/[A-Za-z_$]/.test(ch)) {
      while (i < text.length && /[\w$]/.test(text[i]!)) i++
      push('name', start)
    } else if (/\d/.test(ch) || (ch === '.' && /\d/.test(text[i + 1] ?? ''))) {
      i += NUMBER.exec(text.slice(i))![0].length
      push('num', start)
    } else if (ch === '"' || ch === "'") {
      for (i++; text[i] !== ch; i++) {
        if (i >= text.length || text[i] === '\n') throw syntaxError('Unterminated string', text, start)
        if (text[i] === '\\') i++
      }
      i++
      push('string', start)
    } else if (ch === '`' || (ch === '}' && braces.at(-1) === '${')) {
      if (ch === '}') braces.pop()
      i++
      push('template', start, readTemplateChunk(start))
    } else if (ch === '/' && regexAllowed()) {
      let inClass = false
      for (i++; inClass || text[i] !== '/'; i++) {
        if (i >= text.length || text[i] === '\n') throw syntaxError('Unterminated regular expression', text, start)
        if (text[i] === '\\') i++
        else if (text[i] === '[') inClass = true
        else if (text[i] === ']') inClass = false
      }
      for (i++; /[a-z]/.test(text[i] ?? ''); i++);
      push('regex', start)
    } else {
      let punct = PUNCTUATORS.find((p) => text.startsWith(p, i))
      if (!punct) throw syntaxError(`Unexpected character "${ch}"`, text, i)
      if (punct === '?.' && /\d/.test(text[i + 2] ?? '')) punct = '?' // a ?.5 : b
      if (punct === '{') braces.push('{')
      if (punct === '}') braces.pop()
      i += punct.length
      push('punct', start)
    }
  }
  push('eof', i)
  return { tokens, comments }
}
