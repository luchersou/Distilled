/**
 * From candidates to sorted CSS rules.
 *
 * For each class name: parse it (maybe into several candidates), ask every
 * utility with that root to compile it, wrap the result in `.class-name`,
 * then apply the variants from the inside out. Finally sort everything:
 *
 *   1. by variants: no variant first, then in variant order. Each variant
 *      in use gets a bit, and a candidate's key is the OR of its bits, so
 *      `md:hover:x` comes after both `hover:x` and `md:x`;
 *   2. by the first property set, in PROPERTY_ORDER (`margin` before
 *      `margin-top`, so `m-4 mt-2` works in any order of the HTML);
 *   3. more declarations first (a shorthand-ish utility before a precise one);
 *   4. by class name, so the output is deterministic.
 */
import { atRule, decl, rule, walk, WalkAction, type AstNode, type Rule, type StyleRule } from './ast.ts'
import type { Candidate, Variant } from './candidate.ts'
import type { DesignSystem } from './design-system.ts'
import { PROPERTY_ORDER } from './property-order.ts'
import { asColor } from './utilities.ts'
import { escape } from './utils/escape.ts'
import type { Variants } from './variants.ts'

export interface PropertySort {
  order: number[]
  count: number
}

export interface CompiledRule {
  node: AstNode
  propertySort: PropertySort
}

export function compileCandidates(
  rawCandidates: Iterable<string>,
  ds: DesignSystem,
  { onInvalidCandidate }: { onInvalidCandidate?: (candidate: string) => void } = {},
): { astNodes: AstNode[] } {
  const sorting = new Map<AstNode, { properties: PropertySort; variants: bigint; candidate: string }>()
  const astNodes: AstNode[] = []
  const matches = new Map<string, Candidate[]>()

  for (const raw of rawCandidates) {
    if (ds.invalidCandidates.has(raw)) {
      onInvalidCandidate?.(raw)
      continue
    }
    const candidates = ds.parseCandidate(raw)
    if (candidates.length === 0) {
      onInvalidCandidate?.(raw)
      continue
    }
    matches.set(raw, candidates)
  }

  const variantOrder = ds.getVariantOrder()
  for (const [raw, candidates] of matches) {
    let found = false
    for (const candidate of candidates) {
      const rules = ds.compileAstNodes(candidate)
      if (rules.length === 0) continue
      found = true
      let variants = 0n
      for (const variant of candidate.variants) variants |= 1n << BigInt(variantOrder.get(variant)!)
      for (const { node, propertySort } of rules) {
        sorting.set(node, { properties: propertySort, variants, candidate: raw })
        astNodes.push(node)
      }
    }
    if (!found) onInvalidCandidate?.(raw)
  }

  astNodes.sort((a, z) => {
    const aSort = sorting.get(a)!
    const zSort = sorting.get(z)!
    if (aSort.variants !== zSort.variants) return aSort.variants < zSort.variants ? -1 : 1
    let offset = 0
    while (
      offset < aSort.properties.order.length &&
      offset < zSort.properties.order.length &&
      aSort.properties.order[offset] === zSort.properties.order[offset]
    ) {
      offset++
    }
    return (
      (aSort.properties.order[offset] ?? Infinity) - (zSort.properties.order[offset] ?? Infinity) ||
      zSort.properties.count - aSort.properties.count ||
      (aSort.candidate < zSort.candidate ? -1 : aSort.candidate > zSort.candidate ? 1 : 0)
    )
  })

  return { astNodes }
}

/** One candidate to its rules: one per utility that accepted it, each wrapped in its selector and variants. */
export function compileAstNodes(candidate: Candidate, ds: DesignSystem): CompiledRule[] {
  const asts = compileBaseUtility(candidate, ds)
  if (asts.length === 0) return []
  const rules: CompiledRule[] = []
  const selector = `.${escape(candidate.raw)}`
  for (const nodes of asts) {
    const propertySort = getPropertySort(nodes)
    if (candidate.important) applyImportant(nodes)
    const node: StyleRule = { kind: 'rule', selector, nodes }
    // Innermost first: `md:hover:x` applies `hover`, then wraps that in `md`.
    for (const variant of candidate.variants) {
      if (applyVariant(node, variant, ds.variants) === null) return []
    }
    rules.push({ node, propertySort })
  }
  return rules
}

export function applyVariant(node: Rule, variant: Variant, variants: Variants, depth = 0): null | void {
  if (variant.kind === 'arbitrary') {
    // `[>li]` only means something inside `group-`, `has-` and the like.
    if (variant.relative && depth === 0) return null
    node.nodes = [rule(variant.selector, node.nodes)]
    return
  }

  const { applyFn } = variants.get(variant.root)!

  if (variant.kind === 'compound') {
    // Apply the inner variant to an empty placeholder, let the compound
    // variant rewrite what came out (`&:hover` → `:is(:where(.group):hover &)`),
    // then put the utility into the innermost, still empty rules.
    const isolated = atRule('@slot')
    if (applyVariant(isolated, variant.variant, variants, depth + 1) === null) return null
    if (variant.root === 'not' && isolated.nodes.length > 1) return null
    for (const child of isolated.nodes) {
      if (child.kind !== 'rule' && child.kind !== 'at-rule') return null
      if (applyFn(child, variant) === null) return null
    }
    walk(isolated.nodes, (child) => {
      if ((child.kind === 'rule' || child.kind === 'at-rule') && child.nodes.length === 0) {
        child.nodes = node.nodes
        return WalkAction.Skip
      }
    })
    node.nodes = isolated.nodes
    return
  }

  if (applyFn(node, variant) === null) return null
}

function compileBaseUtility(candidate: Candidate, ds: DesignSystem): AstNode[][] {
  if (candidate.kind === 'arbitrary') {
    // `[color:red]/50`: a modifier on an arbitrary property is an opacity.
    const value = candidate.modifier ? asColor(candidate.value, candidate.modifier, ds.theme) : candidate.value
    return value === null ? [] : [[decl(candidate.property, value)]]
  }
  const asts: AstNode[][] = []
  for (const utility of ds.utilities.get(candidate.root)) {
    if (utility.kind !== candidate.kind) continue
    const nodes = utility.compileFn(candidate as never)
    if (nodes === undefined) continue
    if (nodes === null) return asts
    asts.push(nodes)
  }
  return asts
}

function applyImportant(ast: AstNode[]): void {
  for (const node of ast) {
    if (node.kind === 'at-root') continue
    if (node.kind === 'declaration') node.important = true
    else if (node.kind === 'rule' || node.kind === 'at-rule') applyImportant(node.nodes)
  }
}

/** The PROPERTY_ORDER positions of the properties a utility sets, and how many it sets. */
export function getPropertySort(nodes: AstNode[]): PropertySort {
  const order = new Set<number>()
  let count = 0
  const queue = nodes.slice()
  while (queue.length > 0) {
    const node = queue.shift()!
    if (node.kind === 'declaration') {
      if (node.value === undefined) continue
      count++
      const idx = PROPERTY_ORDER.indexOf(node.property)
      if (idx !== -1) order.add(idx)
    } else if (node.kind === 'rule' || node.kind === 'at-rule') {
      queue.push(...node.nodes)
    }
  }
  return { order: [...order].sort((a, z) => a - z), count }
}
