/**
 * The theme: design tokens as CSS variables.
 *
 * In Tailwind v4 the theme is not a JavaScript object. It is declared in
 * CSS, with `@theme`, as custom properties grouped into *namespaces* by
 * their prefix:
 *
 *   @theme {
 *     --color-brand: oklch(62% 0.2 260);   namespace --color   → bg-brand, text-brand, border-brand...
 *     --spacing: 0.25rem;                  the spacing scale   → p-4 is calc(var(--spacing) * 4)
 *     --breakpoint-tablet: 50rem;          namespace --breakpoint → a `tablet:` variant
 *   }
 *
 * A utility does not get the value, it gets `var(--color-brand)`, so the
 * variables are part of the output and can be changed at runtime. Only the
 * variables some utility actually used are printed (unless marked
 * `static`), which keeps a theme with hundreds of colors free.
 *
 * `--color-*: initial` clears a whole namespace, which is how you replace
 * the default palette instead of adding to it.
 */
import { escape } from './utils/escape.ts'

export const ThemeOptions = {
  NONE: 0,
  /** `@theme inline`: utilities get the value itself, not `var(--x)`. */
  INLINE: 1 << 0,
  /** `@theme reference`: usable by utilities, never printed. */
  REFERENCE: 1 << 1,
  /** `@theme default`: Tailwind's own theme, which any of your values overrides. */
  DEFAULT: 1 << 2,
  /** `@theme static`: always printed, used or not. */
  STATIC: 1 << 3,
  /** Set when a utility's output referenced it. */
  USED: 1 << 4,
} as const

export type ThemeKey = `--${string}`

interface ThemeValue {
  value: string
  options: number
}

/** Keys that look like they belong to a namespace but do not: `--font-weight-bold` is not a font family. */
const IGNORED_KEYS: Record<string, string[]> = {
  '--font': ['--font-weight', '--font-size'],
  '--text': ['--text-color', '--text-shadow'],
}

export class Theme {
  readonly values = new Map<string, ThemeValue>()

  add(key: string, value: string, options: number = ThemeOptions.NONE): void {
    if (key.endsWith('-*')) {
      if (value !== 'initial') throw new Error(`Invalid theme value \`${value}\` for namespace \`${key}\``)
      if (key === '--*') this.values.clear()
      else this.clearNamespace(key.slice(0, -2))
      return
    }
    if (options & ThemeOptions.DEFAULT) {
      const existing = this.values.get(key)
      if (existing && !(existing.options & ThemeOptions.DEFAULT)) return
    }
    if (value === 'initial') this.values.delete(key)
    else this.values.set(key, { value, options })
  }

  clearNamespace(namespace: string): void {
    for (const key of this.values.keys()) {
      if (key === namespace || key.startsWith(`${namespace}-`)) this.values.delete(key)
    }
  }

  get(key: string): string | undefined {
    return this.values.get(key)?.value
  }

  /**
   * The theme key for a candidate value, trying each namespace in order:
   * `bg-red-500` with `['--background-color', '--color']` finds
   * `--color-red-500`. Keys with a nested `--` (like
   * `--text-lg--line-height`) are details of another key, never a match.
   */
  #resolveKey(candidateValue: string | null, themeKeys: readonly ThemeKey[]): string | null {
    for (const namespace of themeKeys) {
      let key = candidateValue === null ? namespace : `${namespace}-${candidateValue}`
      // `p-1.5` looks for `--spacing-1_5`: a dot is not allowed in a custom property name.
      if (!this.values.has(key) && candidateValue?.includes('.')) key = `${namespace}-${candidateValue.replaceAll('.', '_')}`
      if (!this.values.has(key)) continue
      if (key.slice(namespace.length).includes('--')) continue
      if (IGNORED_KEYS[namespace]?.some((ignored) => key.startsWith(ignored))) continue
      return key
    }
    return null
  }

  /** `var(--color-red-500)`, or the value itself for an inline key. */
  resolve(candidateValue: string | null, themeKeys: readonly ThemeKey[]): string | null {
    const key = this.#resolveKey(candidateValue, themeKeys)
    if (key === null) return null
    const { value, options } = this.values.get(key)!
    if (options & ThemeOptions.INLINE) return value
    return `var(${escape(key)}${options & ThemeOptions.REFERENCE ? `, ${value}` : ''})`
  }

  /** The raw value, for things that cannot be a variable (a media query's width). */
  resolveValue(candidateValue: string | null, themeKeys: readonly ThemeKey[]): string | null {
    const key = this.#resolveKey(candidateValue, themeKeys)
    return key === null ? null : this.values.get(key)!.value
  }

  /**
   * Resolves a key and its nested details: `text-lg` gets `--text-lg` and,
   * from `--text-lg--line-height`, its line height.
   */
  resolveWith(
    candidateValue: string,
    themeKeys: readonly ThemeKey[],
    nested: readonly ThemeKey[],
  ): [value: string, extra: Record<string, string>] | null {
    const key = this.#resolveKey(candidateValue, themeKeys)
    if (key === null) return null
    const extra: Record<string, string> = {}
    for (const name of nested) {
      if (this.values.has(`${key}${name}`)) extra[name] = this.resolve(null, [`${key}${name}` as ThemeKey])!
    }
    return [this.resolve(null, [key as ThemeKey])!, extra]
  }

  /** Every key of a namespace, by suffix (`null` for the bare key): how breakpoints become variants. */
  namespace(namespace: string): Map<string | null, string> {
    const result = new Map<string | null, string>()
    for (const [key, { value }] of this.values) {
      if (key === namespace) result.set(null, value)
      else if (key.startsWith(`${namespace}-`) && !key.slice(namespace.length + 1).includes('--')) {
        result.set(key.slice(namespace.length + 1), value)
      }
    }
    return result
  }

  /** Marks a variable as used, so it is printed. Returns true the first time. */
  markUsedVariable(key: string): boolean {
    const entry = this.values.get(key.replaceAll('\\', ''))
    if (!entry || entry.options & ThemeOptions.USED) return false
    entry.options |= ThemeOptions.USED
    return true
  }
}
