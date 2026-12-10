/**
 * Splits `input` on `separator`, but only at the top level: never inside
 * parentheses, brackets, braces or quotes, and never on an escaped
 * character. Everything in Tailwind that looks like simple string
 * splitting goes through here, because class names carry CSS inside them:
 *
 *   segment('hover:[&:nth-child(2)]:p-4', ':')  →  ['hover', '[&:nth-child(2)]', 'p-4']
 *   segment('bg-red-500/[0.5]', '/')            →  ['bg-red-500', '[0.5]']
 */
export function segment(input: string, separator: string): string[] {
  const closing: string[] = []
  const parts: string[] = []
  let start = 0
  for (let i = 0; i < input.length; i++) {
    const char = input[i]!
    if (closing.length === 0 && char === separator) {
      parts.push(input.slice(start, i))
      start = i + 1
      continue
    }
    switch (char) {
      case '\\':
        i++ // the next character is escaped
        break
      case '"':
      case "'":
        // Skip to the closing quote.
        while (++i < input.length && input[i] !== char) if (input[i] === '\\') i++
        break
      case '(':
        closing.push(')')
        break
      case '[':
        closing.push(']')
        break
      case '{':
        closing.push('}')
        break
      case ')':
      case ']':
      case '}':
        if (closing.at(-1) === char) closing.pop()
        break
    }
  }
  parts.push(input.slice(start))
  return parts
}
