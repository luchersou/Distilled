/**
 * A CSS parser for the input stylesheet: rules, at-rules, declarations
 * and nesting, in one pass over the characters. Tailwind needs to read
 * CSS (your stylesheet, its own theme and preflight) only to find its
 * directives, `@theme`, `@utility`, `@apply` and the rest, and to print
 * everything else back.
 *
 * The one subtlety is knowing where things end. A `;` or `{` inside a
 * string, a `url()` or a custom property's parentheses is not syntax.
 */
import { atRule, comment, decl, styleRule, type AstNode, type AtRule, type StyleRule } from './ast.ts'

export function parse(css: string): AstNode[] {
  const root: AstNode[] = []
  const stack: Array<StyleRule | AtRule> = []
  const children = () => stack.at(-1)?.nodes ?? root
  let buffer = ''
  let depth = 0 // parentheses and brackets: `;` and `{` inside them are not syntax

  function flushStatement(): void {
    const text = buffer.trim()
    buffer = ''
    if (text === '') return
    if (text[0] === '@') {
      const [name, params] = splitAtRule(text)
      children().push(atRule(name, params))
      return
    }
    const colon = text.indexOf(':')
    if (colon === -1) throw new Error(`Invalid declaration: \`${text}\``)
    let value = text.slice(colon + 1).trim()
    const important = /!\s*important$/i.test(value)
    if (important) value = value.replace(/!\s*important$/i, '').trim()
    children().push(decl(text.slice(0, colon).trim(), value.replace(/\s+/g, ' '), important))
  }

  for (let i = 0; i < css.length; i++) {
    const char = css[i]!
    if (char === '/' && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2)
      const text = css.slice(i + 2, end === -1 ? css.length : end)
      if (text.startsWith('!')) children().push(comment(text)) // license comments are kept
      i = end === -1 ? css.length : end + 1
    } else if (char === '"' || char === "'") {
      let j = i + 1
      while (j < css.length && css[j] !== char) j += css[j] === '\\' ? 2 : 1
      buffer += css.slice(i, j + 1)
      i = j
    } else if (char === '\\') {
      buffer += css.slice(i, i + 2)
      i++
    } else if (char === '(' || char === '[') {
      depth++
      buffer += char
    } else if (char === ')' || char === ']') {
      depth--
      buffer += char
    } else if (depth > 0) {
      buffer += char
    } else if (char === ';') {
      flushStatement()
    } else if (char === '{') {
      const head = buffer.trim().replace(/\s+/g, ' ')
      buffer = ''
      let node: StyleRule | AtRule
      if (head[0] === '@') {
        const [name, params] = splitAtRule(head)
        node = atRule(name, params)
      } else {
        node = styleRule(head)
      }
      children().push(node)
      stack.push(node)
    } else if (char === '}') {
      flushStatement() // the last declaration may have no `;`
      if (!stack.pop()) throw new Error('Unexpected `}`')
    } else {
      buffer += char
    }
  }
  if (stack.length > 0) throw new Error(`Missing \`}\` after \`${stack.at(-1)!.kind === 'rule' ? (stack.at(-1) as StyleRule).selector : (stack.at(-1) as AtRule).name}\``)
  flushStatement()
  return root
}

function splitAtRule(text: string): [name: string, params: string] {
  const match = /^(@[\w-]+)\s*([\s\S]*)$/.exec(text)!
  return [match[1]!, match[2]!.trim().replace(/\s+/g, ' ')]
}
