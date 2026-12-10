/**
 * Variants: functions that wrap a utility's CSS.
 *
 * A variant gets the rule being built (`.hover\:bg-red-500 { ... }`) and
 * wraps its contents. `hover` nests them in `&:hover`, `md` in
 * `@media (width >= 48rem)`. Variants apply innermost first, so
 * `md:hover:x` is a media query around a hover rule.
 *
 * Four kinds, as in the candidate parser: static (`hover`), functional
 * (`data-[state=open]`, `max-md`), compound (`group-hover`,
 * `not-first`, `has-checked`: they take *another variant* and rewrite the
 * rule it produced), and arbitrary (`[&>li]`, handled by the compiler).
 *
 * Order matters for the cascade, and it is the order of registration:
 * `hover` is registered before `focus`, `focus` before `md`, so in the
 * output `md:` rules come after (and win over) `hover:` rules. Breakpoints
 * share one order number and are sorted among themselves by width.
 */
import { atRoot, atRule, cloneAstNode, decl, rule, styleRule, walk, WalkAction, type AstNode, type AtRule, type Rule, type StyleRule } from './ast.ts'
import type { Variant } from './candidate.ts'
import type { Theme } from './theme.ts'
import { isPositiveInteger } from './utils/infer-data-type.ts'
import { segment } from './utils/segment.ts'

type VariantFn<T extends Variant['kind']> = (rule: Rule, variant: Extract<Variant, { kind: T }>) => null | void
type CompareFn = (a: Variant, z: Variant) => number

/** What a variant produces, and so what a compound variant can take: `group-md` makes no sense, `group-hover` does. */
export const Compounds = { Never: 0, AtRules: 1, StyleRules: 2 } as const

interface VariantInfo {
  kind: Exclude<Variant['kind'], 'arbitrary'>
  order: number
  applyFn: VariantFn<any>
  /** For a compound variant: what it accepts. */
  compoundsWith: number
  /** What this variant is, as the child of a compound variant. */
  compounds: number
}

export class Variants {
  readonly compareFns = new Map<number, CompareFn>()
  readonly variants = new Map<string, VariantInfo>()
  #groupOrder: number | null = null
  #lastOrder = 0

  static(name: string, applyFn: VariantFn<'static'>, { compounds = Compounds.StyleRules as number } = {}): void {
    this.#set(name, { kind: 'static', applyFn, compoundsWith: Compounds.Never, compounds })
  }

  functional(name: string, applyFn: VariantFn<'functional'>, { compounds = Compounds.StyleRules as number } = {}): void {
    this.#set(name, { kind: 'functional', applyFn, compoundsWith: Compounds.Never, compounds })
  }

  compound(name: string, compoundsWith: number, applyFn: VariantFn<'compound'>, { compounds = Compounds.StyleRules as number } = {}): void {
    this.#set(name, { kind: 'compound', applyFn, compoundsWith, compounds })
  }

  /** A variant from CSS (`@custom-variant`): its body, with `@slot` where the utility goes. */
  fromAst(name: string, ast: AstNode[]): void {
    const selectors: string[] = []
    walk(ast, (node) => {
      if (node.kind === 'rule') selectors.push(node.selector)
      else if (node.kind === 'at-rule' && node.name !== '@slot') selectors.push(`${node.name} ${node.params}`)
    })
    this.static(name, (r) => {
      const body = ast.map(cloneAstNode)
      substituteAtSlot(body, r.nodes)
      r.nodes = body
    }, { compounds: compoundsForSelectors(selectors) })
  }

  /** Variants registered inside `fn` share one order number; `compareFn` sorts them. */
  group(fn: () => void, compareFn?: CompareFn): void {
    this.#groupOrder = this.#lastOrder + 1
    if (compareFn) this.compareFns.set(this.#groupOrder, compareFn)
    fn()
    this.#lastOrder = this.#groupOrder
    this.#groupOrder = null
  }

  has(name: string): boolean {
    return this.variants.has(name)
  }

  get(name: string): VariantInfo | undefined {
    return this.variants.get(name)
  }

  kind(name: string): VariantInfo['kind'] | undefined {
    return this.variants.get(name)?.kind
  }

  compoundsWith(parent: string, child: Variant): boolean {
    const parentInfo = this.variants.get(parent)
    const childCompounds = child.kind === 'arbitrary' ? compoundsForSelectors([child.selector]) : this.variants.get(child.root)?.compounds
    if (!parentInfo || parentInfo.kind !== 'compound' || childCompounds === undefined) return false
    return (parentInfo.compoundsWith & childCompounds) !== 0
  }

  /** The cascade order of two variants: by registration, then within a group, then by name and value. */
  compare(a: Variant | null, z: Variant | null): number {
    if (a === z) return 0
    if (a === null) return -1
    if (z === null) return 1
    if (a.kind === 'arbitrary' && z.kind === 'arbitrary') return a.selector < z.selector ? -1 : 1
    if (a.kind === 'arbitrary') return 1
    if (z.kind === 'arbitrary') return -1

    const aOrder = this.variants.get(a.root)!.order
    const zOrder = this.variants.get(z.root)!.order
    if (aOrder !== zOrder) return aOrder - zOrder

    if (a.kind === 'compound' && z.kind === 'compound') {
      const order = this.compare(a.variant, z.variant)
      if (order !== 0) return order
      if (a.modifier && z.modifier) return a.modifier.value < z.modifier.value ? -1 : 1
      return a.modifier ? 1 : z.modifier ? -1 : 0
    }

    const compareFn = this.compareFns.get(aOrder)
    if (compareFn) return compareFn(a, z)
    if (a.root !== z.root) return a.root < z.root ? -1 : 1

    const aValue = a.kind === 'functional' ? a.value : null
    const zValue = z.kind === 'functional' ? z.value : null
    if (aValue === null) return -1
    if (zValue === null) return 1
    if (aValue.kind !== zValue.kind) return aValue.kind === 'arbitrary' ? 1 : -1
    return aValue.value < zValue.value ? -1 : 1
  }

  #set(name: string, info: Omit<VariantInfo, 'order'>): void {
    const existing = this.variants.get(name)
    if (existing) {
      // Redefining (`@custom-variant dark`) keeps the original position in the cascade.
      Object.assign(existing, info)
      return
    }
    let order = this.#groupOrder
    if (order === null) order = this.#lastOrder = this.#lastOrder + 1
    this.variants.set(name, { ...info, order })
  }
}

/** A selector list is a style rule, an at-rule, or (pseudo-elements) something nothing can wrap. */
export function compoundsForSelectors(selectors: string[]): number {
  let compounds: number = Compounds.Never
  for (const selector of selectors) {
    if (selector[0] === '@') {
      if (!/^@(media|supports|container)\b/.test(selector)) return Compounds.Never
      compounds |= Compounds.AtRules
      continue
    }
    if (selector.includes('::')) return Compounds.Never
    compounds |= Compounds.StyleRules
  }
  return compounds
}

/** Replaces each `@slot` with the given nodes. */
export function substituteAtSlot(ast: AstNode[], nodes: AstNode[]): void {
  walk(ast, (node, ctx) => {
    if (node.kind === 'at-rule' && node.name === '@slot') {
      ctx.replaceWith(nodes)
      return WalkAction.Skip
    }
  })
}

export function createVariants(theme: Theme): Variants {
  const variants = new Variants()

  /** `staticVariant('focus', ['&:focus'])`: one rule per selector, each holding the utility. */
  function staticVariant(name: string, selectors: string[], { compounds = compoundsForSelectors(selectors) } = {}): void {
    variants.static(name, (r) => {
      r.nodes = selectors.map((selector) => rule(selector, r.nodes))
    }, { compounds })
  }

  /**
   * The shape shared by `group`, `peer`, `in` and `has`: rewrite the
   * selector of each top-level style rule the inner variant produced.
   * Nested style rules would make the result ambiguous, so they fail.
   */
  function rewriteSelectors(ruleNode: Rule, fn: (selector: string) => string): null | void {
    let didApply = false
    walk([ruleNode], (node, ctx) => {
      if (node.kind !== 'rule') return WalkAction.Continue
      if (ctx.path.some((parent) => parent.kind === 'rule')) {
        didApply = false
        return WalkAction.Stop
      }
      node.selector = fn(node.selector)
      didApply = true
    })
    if (!didApply) return null
  }

  staticVariant('*', [':is(& > *)'], { compounds: Compounds.Never })
  staticVariant('**', [':is(& *)'], { compounds: Compounds.Never })

  // `not-hover`, `not-md`, `not-[.open]`: the inner variant, negated.
  variants.compound('not', Compounds.StyleRules | Compounds.AtRules, (ruleNode, variant) => {
    if ((variant.variant.kind === 'arbitrary' && variant.variant.relative) || variant.modifier) return null
    let didApply = false
    walk([ruleNode], (node, ctx) => {
      if (node.kind !== 'rule' && node.kind !== 'at-rule') return WalkAction.Continue
      if (node.nodes.length > 0) return WalkAction.Continue // find the innermost (empty) rule
      const chain = [...ctx.path, node].filter((n): n is Rule => n.kind === 'rule' || n.kind === 'at-rule')
      const styleRules = chain.filter((n): n is StyleRule => n.kind === 'rule')
      const atRules = chain.filter((n): n is AtRule => n.kind === 'at-rule')
      if (styleRules.length > 1 || atRules.length > 1) return WalkAction.Stop
      const negated: Rule[] = []
      for (const r of styleRules) {
        const selector = negateSelector(r.selector)
        if (selector === null) return WalkAction.Stop
        negated.push(styleRule(selector))
      }
      for (const r of atRules) {
        const negatedRule = negateAtRule(r)
        if (negatedRule === null) return WalkAction.Stop
        negated.push(negatedRule)
      }
      // `&:hover` inside `@media (hover: hover)` becomes either one negated: De Morgan.
      Object.assign(ruleNode, styleRule('&', negated))
      didApply = true
      return WalkAction.Skip
    })
    if (ruleNode.kind === 'rule' && ruleNode.selector === '&' && ruleNode.nodes.length === 1) Object.assign(ruleNode, ruleNode.nodes[0])
    if (!didApply) return null
  })

  // `group-hover`: hovering an ancestor marked `.group`. `group-hover/item` names the group.
  variants.compound('group', Compounds.StyleRules, (ruleNode, variant) => {
    if (variant.variant.kind === 'arbitrary' && variant.variant.relative) return null
    const group = variant.modifier ? `:where(.group\\/${variant.modifier.value})` : ':where(.group)'
    return rewriteSelectors(ruleNode, (selector) => {
      selector = selector.replaceAll('&', group)
      if (segment(selector, ',').length > 1) selector = `:is(${selector})`
      return `:is(${selector} &)`
    })
  })
  // `peer-checked`: a previous sibling marked `.peer`.
  variants.compound('peer', Compounds.StyleRules, (ruleNode, variant) => {
    if (variant.variant.kind === 'arbitrary' && variant.variant.relative) return null
    const peer = variant.modifier ? `:where(.peer\\/${variant.modifier.value})` : ':where(.peer)'
    return rewriteSelectors(ruleNode, (selector) => {
      selector = selector.replaceAll('&', peer)
      if (segment(selector, ',').length > 1) selector = `:is(${selector})`
      return `:is(${selector} ~ &)`
    })
  })

  staticVariant('first-letter', ['&::first-letter'])
  staticVariant('first-line', ['&::first-line'])
  staticVariant('marker', ['& *::marker', '&::marker'])
  staticVariant('selection', ['& *::selection', '&::selection'])
  staticVariant('file', ['&::file-selector-button'])
  staticVariant('placeholder', ['&::placeholder'])
  staticVariant('backdrop', ['&::backdrop'])
  // `before:` adds the `content` a pseudo-element needs to exist at all.
  for (const pseudo of ['before', 'after']) {
    variants.static(pseudo, (r) => {
      r.nodes = [styleRule(`&::${pseudo}`, [
        atRoot([atRule('@property', '--tw-content', [decl('syntax', '"*"'), decl('initial-value', '""'), decl('inherits', 'false')])]),
        decl('content', 'var(--tw-content)'),
        ...r.nodes,
      ])]
    }, { compounds: Compounds.Never })
  }

  const pseudoClasses: Record<string, string> = {
    first: '&:first-child', last: '&:last-child', only: '&:only-child',
    odd: '&:nth-child(odd)', even: '&:nth-child(even)',
    'first-of-type': '&:first-of-type', 'last-of-type': '&:last-of-type',
    visited: '&:visited', target: '&:target', open: '&:is([open], :popover-open, :open)',
    checked: '&:checked', indeterminate: '&:indeterminate', 'placeholder-shown': '&:placeholder-shown',
    autofill: '&:autofill', required: '&:required', valid: '&:valid', invalid: '&:invalid',
    'read-only': '&:read-only', empty: '&:empty', 'focus-within': '&:focus-within',
  }
  for (const [name, selector] of Object.entries(pseudoClasses)) staticVariant(name, [selector])
  // Hover only where hovering exists: a tap on a phone should not leave things "hovered".
  variants.static('hover', (r) => {
    r.nodes = [styleRule('&:hover', [atRule('@media', '(hover: hover)', r.nodes)])]
  })
  staticVariant('focus', ['&:focus'])
  staticVariant('focus-visible', ['&:focus-visible'])
  staticVariant('active', ['&:active'])
  staticVariant('enabled', ['&:enabled'])
  staticVariant('disabled', ['&:disabled'])

  // `in-focus`: inside any focused ancestor, no `.group` needed.
  variants.compound('in', Compounds.StyleRules, (ruleNode, variant) => {
    if (variant.modifier) return null
    return rewriteSelectors(ruleNode, (selector) => `:where(${selector.replaceAll('&', '*')}) &`)
  })
  // `has-checked`: the element contains a checked descendant.
  variants.compound('has', Compounds.StyleRules, (ruleNode, variant) => {
    if (variant.modifier) return null
    return rewriteSelectors(ruleNode, (selector) => `&:has(${selector.replaceAll('&', '*')})`)
  })

  variants.functional('aria', (ruleNode, variant) => {
    if (!variant.value || variant.modifier) return null
    const selector = variant.value.kind === 'arbitrary' ? `[aria-${quoteAttributeValue(variant.value.value)}]` : `[aria-${variant.value.value}="true"]`
    ruleNode.nodes = [styleRule(`&${selector}`, ruleNode.nodes)]
  })
  variants.functional('data', (ruleNode, variant) => {
    if (!variant.value || variant.modifier) return null
    ruleNode.nodes = [styleRule(`&[data-${quoteAttributeValue(variant.value.value)}]`, ruleNode.nodes)]
  })
  variants.functional('nth', (ruleNode, variant) => {
    if (!variant.value || variant.modifier) return null
    if (variant.value.kind === 'named' && !isPositiveInteger(variant.value.value)) return null
    ruleNode.nodes = [styleRule(`&:nth-child(${variant.value.value})`, ruleNode.nodes)]
  })
  // `supports-grid` → `@supports (grid: var(--tw))`: "is this property supported?"
  variants.functional('supports', (ruleNode, variant) => {
    if (!variant.value || variant.modifier) return null
    let value = variant.value.value
    if (/^[\w-]*\s*\(/.test(value)) {
      ruleNode.nodes = [atRule('@supports', value, ruleNode.nodes)]
      return
    }
    if (!value.includes(':')) value = `${value}: var(--tw)`
    if (value[0] !== '(' || value.at(-1) !== ')') value = `(${value})`
    ruleNode.nodes = [atRule('@supports', value, ruleNode.nodes)]
  }, { compounds: Compounds.AtRules })

  staticVariant('motion-safe', ['@media (prefers-reduced-motion: no-preference)'])
  staticVariant('motion-reduce', ['@media (prefers-reduced-motion: reduce)'])
  staticVariant('contrast-more', ['@media (prefers-contrast: more)'])

  // ── Breakpoints and container queries ──────────────────────────────
  // One group each, sorted by width: `max-*` descending, `sm`/`md`/`min-*` ascending.
  // A narrower `max-` must come later to win; a wider `min-` too.
  const widthOf = (namespace: '--breakpoint' | '--container') => (variant: Variant): string | null => {
    if (variant.kind === 'static') return namespace === '--breakpoint' ? theme.resolveValue(variant.root, [namespace]) : null
    if (variant.kind !== 'functional' || !variant.value) return null
    const value = variant.value.kind === 'arbitrary' ? variant.value.value : theme.resolveValue(variant.value.value, [namespace])
    return value === null || value.includes('var(') ? null : value
  }
  const byWidth = (direction: 'asc' | 'desc', width: (v: Variant) => string | null): CompareFn => (a, z) => {
    const aValue = width(a)
    const zValue = width(z)
    if (aValue === null) return direction === 'asc' ? -1 : 1
    if (zValue === null) return direction === 'asc' ? 1 : -1
    return compareBreakpoints(aValue, zValue, direction)
  }
  const breakpoint = widthOf('--breakpoint')
  const media = (query: (value: string) => string): VariantFn<'functional'> => (ruleNode, variant) => {
    const value = breakpoint(variant)
    if (variant.modifier || value === null) return null
    ruleNode.nodes = [atRule('@media', query(value), ruleNode.nodes)]
  }
  variants.group(() => {
    variants.functional('max', media((v) => `(width < ${v})`), { compounds: Compounds.AtRules })
  }, byWidth('desc', breakpoint))
  variants.group(() => {
    for (const [key, value] of theme.namespace('--breakpoint')) {
      if (key === null) continue
      variants.static(key, (ruleNode) => {
        ruleNode.nodes = [atRule('@media', `(width >= ${value})`, ruleNode.nodes)]
      }, { compounds: Compounds.AtRules })
    }
    variants.functional('min', media((v) => `(width >= ${v})`), { compounds: Compounds.AtRules })
  }, byWidth('asc', breakpoint))

  const containerWidth = widthOf('--container')
  // `@md` or `@md/sidebar`: the modifier names the container.
  const container = (op: string): VariantFn<'functional'> => (ruleNode, variant) => {
    const value = containerWidth(variant)
    if (value === null) return null
    const name = variant.modifier ? `${variant.modifier.value} ` : ''
    ruleNode.nodes = [atRule('@container', `${name}(width ${op} ${value})`, ruleNode.nodes)]
  }
  variants.group(() => {
    variants.functional('@max', container('<'), { compounds: Compounds.AtRules })
  }, byWidth('desc', containerWidth))
  variants.group(() => {
    variants.functional('@', container('>='), { compounds: Compounds.AtRules })
    variants.functional('@min', container('>='), { compounds: Compounds.AtRules })
  }, byWidth('asc', containerWidth))

  staticVariant('portrait', ['@media (orientation: portrait)'])
  staticVariant('landscape', ['@media (orientation: landscape)'])
  staticVariant('ltr', ['&:where(:dir(ltr), [dir="ltr"], [dir="ltr"] *)'])
  staticVariant('rtl', ['&:where(:dir(rtl), [dir="rtl"], [dir="rtl"] *)'])
  // The default `dark` follows the OS. `@custom-variant dark (&:where(.dark, .dark *))` makes it a class.
  staticVariant('dark', ['@media (prefers-color-scheme: dark)'])
  staticVariant('starting', ['@starting-style'])
  staticVariant('print', ['@media print'])
  staticVariant('forced-colors', ['@media (forced-colors: active)'])

  return variants
}

function negateSelector(selector: string): string | null {
  if (selector.includes('::')) return null // a pseudo-element cannot be "not"
  return `&:not(${segment(selector, ',').map((s) => s.replaceAll('&', '*')).join(', ')})`
}

function negateAtRule(node: AtRule): AtRule | null {
  if (!['@media', '@supports', '@container'].includes(node.name)) return null
  if (segment(node.params, ',').length > 1) return null
  const condition = node.params.trim()
  if (node.name === '@container') {
    // `@container sidebar (width >= 20rem)` → `@container sidebar not (width >= 20rem)`.
    const match = /^([\w-]+)\s+(not\s+)?(\(.*\))$/.exec(condition)
    if (match) return atRule(node.name, match[2] ? `${match[1]} ${match[3]}` : `${match[1]} not ${match[3]}`)
  }
  const parts = segment(condition, ' ')
  return atRule(node.name, parts[0] === 'not' ? parts.slice(1).join(' ') : `not ${condition}`)
}

/** `data-[state=open]` → `[data-state="open"]`. */
function quoteAttributeValue(input: string): string {
  if (!input.includes('=')) return input
  const [attribute, ...rest] = segment(input, '=')
  const value = rest.join('=').trim()
  if (value[0] === '"' || value[0] === "'") return input
  return `${attribute}="${value}"`
}

/** Widths with the same unit compare as numbers; different units, as strings (the original does the same). */
function compareBreakpoints(a: string, z: string, direction: 'asc' | 'desc'): number {
  if (a === z) return 0
  const aUnit = a.replace(/^[\d.]+/, '')
  const zUnit = z.replace(/^[\d.]+/, '')
  const order = aUnit === zUnit ? parseFloat(a) - parseFloat(z) : aUnit < zUnit ? -1 : 1
  return direction === 'asc' ? order : -order
}
