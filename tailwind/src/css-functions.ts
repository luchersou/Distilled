/**
 * Tailwind's CSS functions, replaced at build time:
 *
 *   --spacing(4)                 → calc(var(--spacing) * 4)
 *   --theme(--color-red-500)     → var(--color-red-500)
 *   --theme(--x, fallback)       → var(--x, fallback), or just the fallback if the theme has no --x
 *   --alpha(var(--c) / 50%)      → color-mix(in oklab, var(--c) 50%, transparent)
 *
 * Utilities use them too: a bare spacing value like `p-4` first becomes
 * `--spacing(4)`, and this pass turns it into CSS.
 */
import { walk, type AstNode } from './ast.ts'
import type { Theme } from './theme.ts'
import { segment } from './utils/segment.ts'

export function withAlpha(value: string, alpha: string): string {
  const n = Number(alpha)
  if (!Number.isNaN(n)) alpha = `${n * 100}%` // 0.5 → 50%
  if (alpha === '100%') return value
  return `color-mix(in oklab, ${value} ${alpha}, transparent)`
}

const FUNCTIONS: Record<string, (args: string[], theme: Theme) => string> = {
  '--spacing': ([multiplier], theme) => {
    if (multiplier === undefined || theme.get('--spacing') === undefined) throw new Error('--spacing() needs a --spacing value in the theme')
    return `calc(${theme.resolve(null, ['--spacing'])} * ${multiplier})`
  },
  '--theme': ([key, ...fallback], theme) => {
    if (!key?.startsWith('--')) throw new Error(`--theme(${key}) needs a theme variable`)
    const rest = fallback.join(', ')
    if (theme.get(key) === undefined) {
      if (fallback.length === 0) throw new Error(`Could not resolve --theme(${key})`)
      return rest
    }
    return `var(${key}${rest && rest !== 'initial' ? `, ${rest}` : ''})`
  },
  '--alpha': ([args]) => {
    const [color, alpha] = segment(args ?? '', '/').map((s) => s.trim())
    return alpha ? withAlpha(color!, alpha) : color!
  },
}

/** Replaces every Tailwind function call in `value`, innermost first. */
export function substituteFunctionsInValue(value: string, theme: Theme): string {
  for (;;) {
    const match = /--(spacing|theme|alpha)\(/.exec(value)
    if (!match) return value
    // Find the matching parenthesis.
    const start = match.index + match[0].length
    let depth = 1
    let end = start
    while (end < value.length && depth > 0) {
      if (value[end] === '(') depth++
      else if (value[end] === ')') depth--
      end++
    }
    const inner = substituteFunctionsInValue(value.slice(start, end - 1), theme)
    const args = segment(inner, ',').map((arg) => arg.trim())
    value = value.slice(0, match.index) + FUNCTIONS[`--${match[1]}`]!(args, theme) + value.slice(end)
  }
}

export function substituteFunctions(ast: AstNode[], theme: Theme): void {
  walk(ast, (node) => {
    if (node.kind === 'declaration' && node.value?.includes('--')) node.value = substituteFunctionsInValue(node.value, theme)
    else if (node.kind === 'at-rule' && node.params.includes('--')) node.params = substituteFunctionsInValue(node.params, theme)
  })
}
