/**
 * What kind of CSS value is this? Arbitrary values do not say which
 * property they are for, so `text-[12px]` (a length: font size) and
 * `text-[#f00]` (a color) must be told apart by looking at the value. A
 * type hint settles it explicitly: `text-[length:var(--size)]`.
 *
 * `var(...)` could be anything, so it has no type: the utility decides.
 */
export type DataType = 'color' | 'length' | 'percentage' | 'number' | 'integer' | 'url' | 'angle' | 'family-name'

const NAMED_COLORS = new Set([
  'transparent', 'currentcolor', 'black', 'white', 'red', 'green', 'blue', 'yellow', 'orange', 'purple',
  'pink', 'gray', 'grey', 'silver', 'navy', 'teal', 'aqua', 'fuchsia', 'lime', 'maroon', 'olive', 'rebeccapurple',
])
const COLOR_FUNCTIONS = /^(rgba?|hsla?|hwb|(ok)?(lab|lch)|color|color-mix|light-dark)\(/i
const LENGTH_UNITS = /^-?(\d*\.)?\d+(e[+-]?\d+)?(cm|mm|q|in|pc|pt|px|em|ex|ch|rem|lh|rlh|vw|vh|vmin|vmax|vb|vi|svw|svh|lvw|lvh|dvw|dvh|cqw|cqh|cqi|cqb|cqmin|cqmax)$/i
const MATH = /^(calc|min|max|clamp)\(/i

const CHECKS: Record<DataType, (value: string) => boolean> = {
  color: (v) => /^#([\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})$/i.test(v) || COLOR_FUNCTIONS.test(v) || NAMED_COLORS.has(v.toLowerCase()),
  length: (v) => v === '0' || LENGTH_UNITS.test(v) || (MATH.test(v) && !v.includes('%')),
  percentage: (v) => /^-?(\d*\.)?\d+%$/.test(v) || (MATH.test(v) && v.includes('%')),
  number: (v) => /^-?(\d*\.)?\d+$/.test(v),
  integer: (v) => /^-?\d+$/.test(v),
  url: (v) => /^url\(/i.test(v),
  angle: (v) => /^-?(\d*\.)?\d+(deg|rad|grad|turn)$/i.test(v),
  'family-name': (v) => /^(['"]).*\1$/.test(v) || /^[a-z][\w -]*(,\s*[\w '"-]+)+$/i.test(v),
}

/** The first of `types` that `value` is, or null if none (or if it is a `var()`). */
export function inferDataType(value: string, types: readonly DataType[]): DataType | null {
  if (value.startsWith('var(')) return null
  for (const type of types) if (CHECKS[type](value)) return type
  return null
}

export const isPositiveInteger = (value: string): boolean => /^\d+$/.test(value)

/** Spacing multipliers come in steps of a quarter: `p-4`, `p-0.5`, `p-2.25`, not `p-0.1`. */
export function isValidSpacingMultiplier(value: string): boolean {
  const n = Number(value)
  return /^\d+(\.\d+)?$/.test(value) && n >= 0 && n % 0.25 === 0
}

export function isValidOpacityValue(value: string): boolean {
  const n = Number(value)
  return /^\d+(\.\d+)?$/.test(value) && n >= 0 && n <= 100 && n % 0.25 === 0
}
