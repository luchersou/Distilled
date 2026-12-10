/**
 * Candidates: what a class name means.
 *
 * Tailwind does not have a list of class names. It has a list of *roots*
 * (`bg`, `p`, `-mt`, `grid-cols`...) and of variants (`hover`, `md`,
 * `group`...), and parses any string it finds into a structure:
 *
 *   md:hover:bg-red-500/50!
 *   └┬┘ └─┬─┘ └┬┘ └──┬──┘ └┬┘ └ important
 *    │    │    │     │     └ modifier (here: opacity)
 *    │    │    │     └ value: named, looked up in the theme
 *    │    │    └ root: a registered functional utility
 *    └────┴ variants, innermost (closest to the utility) first after parsing
 *
 *   w-[calc(100%-2rem)]   arbitrary value         [mask-type:alpha]   arbitrary property
 *   bg-(--brand)          a variable, shorthand   [&>li]:p-2          arbitrary variant
 *
 * Which part of `bg-red-500` is the root? The parser tries each `-` from
 * the right and keeps the prefixes that are registered roots, so the
 * same string can yield more than one candidate. A candidate that no
 * utility can compile is simply ignored: Tailwind sees every word of
 * every file, and most of them are not classes.
 */
import type { DesignSystem } from './design-system.ts'
import { decodeArbitraryValue, isValidArbitrary } from './utils/decode-arbitrary-value.ts'
import { segment } from './utils/segment.ts'

export interface ArbitraryUtilityValue {
  kind: 'arbitrary'
  /** From a type hint: `length` in `text-[length:var(--x)]`. */
  dataType: string | null
  value: string
}

export interface NamedUtilityValue {
  kind: 'named'
  value: string
  /** `1/2` in `w-1/2`: the "modifier" might be the second half of a fraction. */
  fraction: string | null
}

export interface CandidateModifier {
  kind: 'arbitrary' | 'named'
  value: string
}

export type Variant =
  /** `[&>li]`, `[@media(scripting:none)]`. Relative ones (`[>li]`) only make sense inside `group-` and the like. */
  | { kind: 'arbitrary'; selector: string; relative: boolean }
  /** `hover`, `md`, `dark`. */
  | { kind: 'static'; root: string }
  /** `data-[state=open]`, `aria-checked`, `min-[600px]`, `supports-grid`. */
  | { kind: 'functional'; root: string; value: CandidateModifier | null; modifier: CandidateModifier | null }
  /** `group-hover`, `not-first`, `has-checked`: a variant applied through another. */
  | { kind: 'compound'; root: string; modifier: CandidateModifier | null; variant: Variant }

interface CandidateBase {
  variants: Variant[]
  important: boolean
  raw: string
}

export type Candidate =
  | (CandidateBase & { kind: 'arbitrary'; property: string; value: string; modifier: CandidateModifier | null })
  | (CandidateBase & { kind: 'static'; root: string })
  | (CandidateBase & {
      kind: 'functional'
      root: string
      value: ArbitraryUtilityValue | NamedUtilityValue | null
      modifier: CandidateModifier | null
    })

export function* parseCandidate(input: string, ds: DesignSystem): Generator<Candidate> {
  // `md:hover:p-4` → variants `md`, `hover`; base `p-4`. Colons inside brackets do not split.
  const rawVariants = segment(input, ':')
  let base = rawVariants.pop()!
  const variants: Variant[] = []
  for (let i = rawVariants.length - 1; i >= 0; i--) {
    const variant = ds.parseVariant(rawVariants[i]!)
    if (variant === null) return
    variants.push(variant)
  }

  let important = false
  if (base.endsWith('!')) {
    important = true
    base = base.slice(0, -1)
  } else if (base.startsWith('!')) {
    important = true // the v3 position, still accepted
    base = base.slice(1)
  }

  if (ds.utilities.has(base, 'static') && !base.includes('[')) {
    yield { kind: 'static', root: base, variants, important, raw: input }
  }

  const [baseWithoutModifier = '', modifierSegment = null, extra] = segment(base, '/')
  if (extra !== undefined) return
  const modifier = modifierSegment === null ? null : parseModifier(modifierSegment)
  if (modifierSegment !== null && modifier === null) return

  // Arbitrary property: `[mask-type:alpha]`.
  if (baseWithoutModifier[0] === '[') {
    if (!baseWithoutModifier.endsWith(']')) return
    const inner = baseWithoutModifier.slice(1, -1)
    const colon = inner.indexOf(':')
    if (colon <= 0 || colon === inner.length - 1 || !/^-?-?[a-z][\w-]*$/.test(inner.slice(0, colon))) return
    const value = decodeArbitraryValue(inner.slice(colon + 1))
    if (!isValidArbitrary(value)) return
    yield { kind: 'arbitrary', property: inner.slice(0, colon), value, modifier, variants, important, raw: input }
    return
  }

  // Which prefix is the root?
  let roots: Iterable<[root: string, value: string | null]>
  if (baseWithoutModifier.endsWith(']')) {
    const idx = baseWithoutModifier.indexOf('-[')
    if (idx === -1) return
    const root = baseWithoutModifier.slice(0, idx)
    if (!ds.utilities.has(root, 'functional')) return
    roots = [[root, baseWithoutModifier.slice(idx + 1)]]
  } else if (baseWithoutModifier.endsWith(')')) {
    // `bg-(--brand)` is short for `bg-[var(--brand)]`; `text-(length:--x)` keeps a type hint.
    const idx = baseWithoutModifier.indexOf('-(')
    if (idx === -1) return
    const root = baseWithoutModifier.slice(0, idx)
    if (!ds.utilities.has(root, 'functional')) return
    const parts = segment(baseWithoutModifier.slice(idx + 2, -1), ':')
    const variable = parts.at(-1)!
    if (!variable.startsWith('--') || parts.length > 2 || !isValidArbitrary(variable)) return
    roots = [[root, parts.length === 2 ? `[${parts[0]}:var(${variable})]` : `[var(${variable})]`]]
  } else {
    roots = findRoots(baseWithoutModifier, (root) => ds.utilities.has(root, 'functional'))
  }

  for (const [root, value] of roots) {
    const candidate: Extract<Candidate, { kind: 'functional' }> = { kind: 'functional', root, value: null, modifier, variants, important, raw: input }
    if (value === null) {
      yield candidate
      continue
    }
    const open = value.indexOf('[')
    if (open !== -1) {
      if (!value.endsWith(']')) return
      let arbitrary = decodeArbitraryValue(value.slice(open + 1, -1))
      if (!isValidArbitrary(arbitrary)) continue
      // A type hint is a lowercase word before the first `:`.
      let dataType: string | null = null
      const hint = /^([a-z-]+):/.exec(arbitrary)
      if (hint) {
        dataType = hint[1]!
        arbitrary = arbitrary.slice(hint[0].length)
      }
      if (arbitrary.trim() === '') continue
      candidate.value = { kind: 'arbitrary', dataType, value: arbitrary }
    } else {
      const fraction = modifierSegment === null || modifier?.kind === 'arbitrary' ? null : `${value}/${modifierSegment}`
      candidate.value = { kind: 'named', value, fraction }
    }
    yield candidate
  }
}

function parseModifier(modifier: string): CandidateModifier | null {
  if (modifier.startsWith('[') && modifier.endsWith(']')) {
    const value = decodeArbitraryValue(modifier.slice(1, -1))
    return isValidArbitrary(value) && value.trim() !== '' ? { kind: 'arbitrary', value } : null
  }
  if (modifier.startsWith('(') && modifier.endsWith(')')) {
    const variable = modifier.slice(1, -1)
    return variable.startsWith('--') && isValidArbitrary(variable) ? { kind: 'arbitrary', value: `var(${variable})` } : null
  }
  return /^[\w.-]+$/.test(modifier) ? { kind: 'named', value: modifier } : null
}

export function parseVariant(variant: string, ds: DesignSystem): Variant | null {
  if (variant.startsWith('[') && variant.endsWith(']')) {
    let selector = decodeArbitraryValue(variant.slice(1, -1))
    if (!isValidArbitrary(selector) || selector.trim() === '') return null
    const relative = selector[0] === '>' || selector[0] === '+' || selector[0] === '~'
    // `[.dark_&]` says where the element goes; `[:checked]` alone means the element itself.
    if (!relative && selector[0] !== '@' && !selector.includes('&')) selector = `&:is(${selector})`
    return { kind: 'arbitrary', selector, relative }
  }

  const [withoutModifier = '', modifierSegment = null, extra] = segment(variant, '/')
  if (extra !== undefined) return null
  const modifier = modifierSegment === null ? null : parseModifier(modifierSegment)
  if (modifierSegment !== null && modifier === null) return null

  for (const [root, value] of findRoots(withoutModifier, (root) => ds.variants.has(root))) {
    switch (ds.variants.kind(root)) {
      case 'static':
        if (value !== null || modifier !== null) return null
        return { kind: 'static', root }
      case 'functional': {
        if (value === null) return { kind: 'functional', root, value: null, modifier }
        if (value.endsWith(']')) {
          if (!value.startsWith('[')) continue
          const arbitrary = decodeArbitraryValue(value.slice(1, -1))
          if (!isValidArbitrary(arbitrary) || arbitrary.trim() === '') return null
          return { kind: 'functional', root, value: { kind: 'arbitrary', value: arbitrary }, modifier }
        }
        if (value.endsWith(')')) {
          if (!value.startsWith('(')) continue
          return { kind: 'functional', root, value: { kind: 'arbitrary', value: `var(${value.slice(1, -1)})` }, modifier }
        }
        return { kind: 'functional', root, value: { kind: 'named', value }, modifier }
      }
      case 'compound': {
        if (value === null) return null
        const inner = ds.parseVariant(value)
        if (inner === null || !ds.variants.compoundsWith(root, inner)) return null
        return { kind: 'compound', root, modifier, variant: inner }
      }
    }
  }
  return null
}

/**
 * Every split of `input` into a registered root and a value, longest root
 * first: `grid-cols-3` → `grid-cols` + `3`. A container query variant
 * `@md` is `@` + `md`.
 */
export function findRoots(input: string, exists: (root: string) => boolean): Array<[string, string | null]> {
  if (exists(input)) return [[input, null]]
  const roots: Array<[string, string | null]> = []
  for (let idx = input.lastIndexOf('-'); idx > 0; idx = input.lastIndexOf('-', idx - 1)) {
    const root = input.slice(0, idx)
    const value = input.slice(idx + 1)
    if (value === '') break
    if (exists(root)) roots.push([root, value])
  }
  if (input[0] === '@' && exists('@')) roots.push(['@', input.slice(1)])
  return roots
}
