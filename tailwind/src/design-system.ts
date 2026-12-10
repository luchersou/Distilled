/**
 * The design system: theme + utilities + variants, with the caches that
 * make rebuilds cheap.
 *
 * A dev server rebuilds on every save, and almost every class it sees was
 * seen before. So parsing and compiling are memoized per string and per
 * candidate: the second time `hover:bg-red-500` shows up costs a map lookup.
 * Caching parsed variants also gives every variant a single object, which
 * the sort uses as a map key.
 */
import { styleRule, walk, WalkAction, type AstNode } from './ast.ts'
import { parseCandidate, parseVariant, type Candidate, type Variant } from './candidate.ts'
import { applyVariant, compileAstNodes, compileCandidates, type CompiledRule } from './compile.ts'
import { substituteFunctions } from './css-functions.ts'
import type { Theme } from './theme.ts'
import { createUtilities, type Utilities } from './utilities.ts'
import { escape as escapeClass } from './utils/escape.ts'
import { createVariants, type Variants } from './variants.ts'

export interface DesignSystem {
  theme: Theme
  utilities: Utilities
  variants: Variants
  /** Class names that must never produce CSS (`@source not inline(...)`). */
  invalidCandidates: Set<string>
  parseCandidate(raw: string): Candidate[]
  parseVariant(raw: string): Variant | null
  compileAstNodes(candidate: Candidate): CompiledRule[]
  /** Every variant seen so far, to its position in the cascade. */
  getVariantOrder(): Map<Variant, number>
  /** For tools like the Prettier plugin: each class with its sort key, `null` if it is not a utility. */
  getClassOrder(classes: string[]): Array<[string, bigint | null]>
}

export function buildDesignSystem(theme: Theme): DesignSystem {
  const parsedVariants = new Map<string, Variant | null>()
  const parsedCandidates = new Map<string, Candidate[]>()
  const compiled = new Map<Candidate, CompiledRule[]>()
  let variantOrder: { size: number; order: Map<Variant, number> } | null = null

  const ds: DesignSystem = {
    theme,
    utilities: createUtilities(theme),
    variants: createVariants(theme),
    invalidCandidates: new Set(),

    parseCandidate(raw) {
      let result = parsedCandidates.get(raw)
      if (!result) parsedCandidates.set(raw, (result = [...parseCandidate(raw, ds)]))
      return result
    },

    parseVariant(raw) {
      if (!parsedVariants.has(raw)) parsedVariants.set(raw, parseVariant(raw, ds))
      return parsedVariants.get(raw)!
    },

    compileAstNodes(candidate) {
      let result = compiled.get(candidate)
      if (result) return result
      result = compileAstNodes(candidate, ds)
      try {
        const nodes = result.map((r) => r.node)
        substituteFunctions(nodes, theme) // `--spacing(4)` → `calc(var(--spacing) * 4)`
        substituteAtVariant(nodes, ds) // `@variant` inside an `@utility`
      } catch {
        result = [] // a bad value in a class name is not an error, just not a utility
      }
      compiled.set(candidate, result)
      return result
    },

    getVariantOrder() {
      if (variantOrder?.size === parsedVariants.size) return variantOrder.order
      const sorted = [...parsedVariants.values()].filter((v): v is Variant => v !== null)
      sorted.sort((a, z) => ds.variants.compare(a, z))
      // Variants that compare equal (two spellings of one thing) share a bit.
      const order = new Map<Variant, number>()
      let index = 0
      sorted.forEach((variant, i) => {
        if (i > 0 && ds.variants.compare(sorted[i - 1]!, variant) !== 0) index++
        order.set(variant, index)
      })
      variantOrder = { size: parsedVariants.size, order }
      return order
    },

    getClassOrder(classes) {
      const { astNodes } = compileCandidates(classes, ds)
      const index = new Map<string, bigint>()
      // The position in the sorted output is the key; `.class` selectors map back to their class.
      astNodes.forEach((node, i) => {
        if (node.kind !== 'rule') return
        const raw = classes.find((c) => node.selector === `.${escapeClass(c)}`)
        if (raw !== undefined && !index.has(raw)) index.set(raw, BigInt(i))
      })
      return classes.map((c) => [c, index.get(c) ?? null])
    },
  }
  return ds
}

/** `@variant hover { ... }` in CSS: the body wrapped by the variant, as if it were a utility. */
export function substituteAtVariant(ast: AstNode[], ds: DesignSystem): void {
  walk(ast, (node, ctx) => {
    if (node.kind !== 'at-rule' || node.name !== '@variant') return
    const variant = ds.parseVariant(node.params)
    if (variant === null) throw new Error(`Cannot use \`@variant\` with unknown variant: ${node.params}`)
    const wrapper = styleRule('&', node.nodes)
    if (applyVariant(wrapper, variant, ds.variants) === null) throw new Error(`Cannot use \`@variant\` with variant: ${node.params}`)
    // Nested variants (`@variant md { @variant hover { ... } }`) are resolved inside first.
    substituteAtVariant(wrapper.nodes, ds)
    ctx.replaceWith(wrapper)
    return WalkAction.Skip
  })
}
