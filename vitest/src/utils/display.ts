/**
 * Values on one line, for assertion messages: `expected [ 1, 2 ] to include 3`.
 *
 * Vitest's `expect` is built on Chai, and Chai prints values with loupe:
 * strings in single quotes, spaces inside brackets, long values cut short
 * with `…(n)`. This is a small loupe. Snapshots and diffs use the other
 * printer, pretty-format, which spreads values over many lines.
 */

/** Past this many characters, arrays and objects stop listing their items (Chai's `truncateThreshold`). */
const TRUNCATE = 40

function list(items: string[], open: string, close: string, total: number): string {
  if (items.length === 0 && total === 0) return `${open}${close}`
  const shown: string[] = []
  let length = 0
  for (const item of items) {
    if (shown.length > 0 && length + item.length > TRUNCATE) break
    shown.push(item)
    length += item.length + 2
  }
  if (shown.length < total) shown.push(`…(${total - shown.length})`)
  return `${open} ${shown.join(', ')} ${close}`
}

export function display(value: unknown, seen: unknown[] = []): string {
  switch (typeof value) {
    case 'string':
      return `'${value.replace(/'/g, "\\'")}'`
    case 'number':
      return Object.is(value, -0) ? '-0' : String(value)
    case 'bigint':
      return `${value}n`
    case 'symbol':
      return value.toString()
    case 'function':
      return `[Function ${value.name || '(anonymous)'}]`
    case 'undefined':
    case 'boolean':
      return String(value)
  }
  if (value === null) return 'null'
  if (seen.includes(value)) return '[Circular]'
  const next = [...seen, value]
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? 'Invalid Date' : value.toISOString()
  if (value instanceof RegExp) return String(value)
  if (value instanceof Error) return `${value.name}: ${value.message}`
  if (Array.isArray(value)) return list(value.map((v) => display(v, next)), '[', ']', value.length)
  if (value instanceof Map) {
    const entries = [...value].map(([k, v]) => `${display(k, next)} => ${display(v, next)}`)
    return 'Map{' + list(entries, '', '', value.size).trim() + '}'
  }
  if (value instanceof Set) return 'Set{' + list([...value].map((v) => display(v, next)), '', '', value.size).trim() + '}'
  if (isAsymmetric(value)) return value.toString()
  const keys = Object.keys(value as object)
  const entries = keys.map((key) => `${/^[A-Za-z_$][\w$]*$/.test(key) ? key : display(key)}: ${display((value as any)[key], next)}`)
  const name = Object.getPrototypeOf(value)?.constructor?.name
  const prefix = name && name !== 'Object' ? name : ''
  return prefix + list(entries, '{', '}', keys.length)
}

export function isAsymmetric(value: unknown): value is { toString(): string; asymmetricMatch(other: unknown): boolean } {
  return typeof value === 'object' && value !== null && (value as any).$$typeof === Symbol.for('jest.asymmetricMatcher')
}
