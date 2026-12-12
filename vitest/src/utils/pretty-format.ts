/**
 * Values over many lines, for snapshots and diffs (Vitest's fork of Jest's
 * pretty-format):
 *
 *   {
 *     "items": [
 *       "apple",
 *     ],
 *     "total": 3,
 *   }
 *
 * The output must be stable, because snapshots are compared as text: object
 * keys are sorted, every item ends with a comma (so adding one changes one
 * line of a diff), and plain objects and arrays carry no `Object`/`Array`
 * prefix (Vitest's `printBasicPrototype: false`). Instances of classes keep
 * their name: `User { ... }`.
 */
import { isAsymmetric } from './display.ts'

export interface PrettyFormatOptions {
  indent?: string
  /** Everything on one line: `{"a": 1, "b": [1, 2]}`. */
  min?: boolean
}

export function prettyFormat(value: unknown, options: PrettyFormatOptions = {}): string {
  const { indent: step = '  ', min = false } = options

  function items(entries: string[], indentation: string, open: string, close: string): string {
    if (entries.length === 0) return `${open}${close}`
    if (min) return `${open}${entries.join(', ')}${close}`
    const inner = indentation + step
    return `${open}\n${entries.map((e) => `${inner}${e},\n`).join('')}${indentation}${close}`
  }

  function print(val: unknown, indentation: string, seen: unknown[]): string {
    switch (typeof val) {
      case 'string':
        return `"${val}"`
      case 'number':
        return Object.is(val, -0) ? '-0' : String(val)
      case 'bigint':
        return `${val}n`
      case 'symbol':
        return val.toString()
      case 'function':
        return (val as any)._isMockFunction ? `[MockFunction ${(val as any).getMockName()}]` : `[Function ${val.name || 'anonymous'}]`
      case 'undefined':
      case 'boolean':
        return String(val)
    }
    if (val === null) return 'null'
    if (seen.includes(val)) return '[Circular]'
    const next = [...seen, val]
    const inner = indentation + step
    if (val instanceof Date) return Number.isNaN(val.getTime()) ? 'Date { NaN }' : val.toISOString()
    if (val instanceof RegExp) return String(val)
    if (val instanceof Error) return `[${val.name}: ${val.message}]`
    if (isAsymmetric(val)) {
      const sample = (val as any).sample
      const name = val.toString()
      return sample === undefined || typeof sample !== 'object' ? name : `${name} ${print(sample, indentation, next)}`
    }
    if (Array.isArray(val)) return items(val.map((v) => print(v, inner, next)), indentation, '[', ']')
    if (val instanceof Map) {
      const entries = [...val].map(([k, v]) => `${print(k, inner, next)} => ${print(v, inner, next)}`)
      return items(entries, indentation, 'Map {', '}')
    }
    if (val instanceof Set) return items([...val].map((v) => print(v, inner, next)), indentation, 'Set {', '}')
    const name = Object.getPrototypeOf(val)?.constructor?.name
    const prefix = name && name !== 'Object' ? `${name} ` : ''
    const keys = Object.keys(val as object).sort()
    const entries = keys.map((key) => `"${key}": ${print((val as any)[key], inner, next)}`)
    return items(entries, indentation, `${prefix}{`, '}')
  }

  return print(value, '', [])
}
