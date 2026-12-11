/**
 * Strings, numbers and template literals: the only places where Prettier
 * changes characters inside a token, and only to normalize them.
 */
import { lineSuffixBoundary, replaceEndOfLine, type Doc } from '../../document/builders.ts'
import { printDocToString } from '../../document/printer.ts'
import type { AstPath } from '../../common/ast-path.ts'
import type { ParserOptions, Print } from '../../options.ts'

/**
 * Double quotes (or single with `singleQuote`), unless the other kind means
 * fewer escapes: 'say "hi"' stays as it is. Escapes that do nothing are
 * removed (`\d` is `d`), and the quote that now needs it gets one.
 */
export function printString(raw: string, options: ParserOptions): string {
  const content = raw.slice(1, -1)
  const preferred = options.singleQuote ? "'" : '"'
  const alternate = preferred === '"' ? "'" : '"'
  const count = (quote: string) => content.split(quote).length - 1
  const enclosing = count(preferred) > count(alternate) ? alternate : preferred
  const unwantedEscape = /^[^\n\r"'0-7\\bfnrt-vx\u2028\u2029]$/
  const newContent = content.replaceAll(/\\(.)|(["'])/gs, (match, escaped: string | undefined, quote: string | undefined) => {
    if (escaped === (enclosing === '"' ? "'" : '"')) return escaped
    if (quote === enclosing) return '\\' + quote
    if (quote) return quote
    return unwantedEscape.test(escaped!) ? escaped! : match
  })
  return enclosing + newContent + enclosing
}

/** Lowercase, no useless zeros or signs: `0XAB` → `0xab`, `1.50` → `1.5`, `.5` → `0.5`, `5.` → `5`, `1e+10` → `1e10`. */
export function printNumber(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/^([+-]?[\d.]+e)(?:\+|(-))?0*(\d)/, '$1$2$3')
    .replace(/^([+-]?[\d.]+)e[+-]?0+$/, '$1')
    .replace(/^([+-])?\./, '$10.')
    .replace(/(\.\d+?)0+(?=e|$)/, '$1')
    .replace(/\.(?=e|$)/, '')
}

/**
 * The text of a template is kept byte for byte. The expressions inside
 * `${}` are formatted, but never broken across lines: a newline there
 * would change nothing for the code and a lot for the reader.
 */
export function printTemplateLiteral(path: AstPath, options: ParserOptions, print: Print): Doc {
  const node = path.node
  const expressions = path.map(() => print(), 'expressions')
  const parts: Doc[] = ['`']
  node.quasis.forEach((quasi: { value: { raw: string } }, i: number) => {
    parts.push(replaceEndOfLine(quasi.value.raw))
    if (i < expressions.length) {
      const printed = printDocToString(expressions[i]!, { ...options, printWidth: Infinity })
      parts.push('${', printed, lineSuffixBoundary, '}')
    }
  })
  parts.push('`')
  return parts
}
