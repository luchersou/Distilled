/**
 * `@apply`: utilities inlined into your own CSS.
 *
 *   .btn { @apply px-4 py-2 hover:bg-blue-600; }
 *
 * Each class is compiled exactly as if it were in your HTML; then its
 * rule's contents (declarations, and the nested `&:hover` the variant
 * made) replace the `@apply`. Since the result is already sorted, the
 * order you write classes in after `@apply` does not matter either.
 */
import { cloneAstNode, walk, WalkAction, type AstNode } from './ast.ts'
import { compileCandidates } from './compile.ts'
import type { DesignSystem } from './design-system.ts'

export function substituteAtApply(ast: AstNode[], ds: DesignSystem): void {
  walk(ast, (node, ctx) => {
    if (node.kind !== 'at-rule' || node.name !== '@apply') return
    const candidates = node.params.split(/\s+/).filter(Boolean)
    const { astNodes } = compileCandidates(candidates, ds, {
      onInvalidCandidate(candidate) {
        throw new Error(`Cannot apply unknown utility class \`${candidate}\``)
      },
    })
    const replacement: AstNode[] = []
    for (const compiled of astNodes) {
      const copy = cloneAstNode(compiled) // compiled nodes are cached: never mutate them
      if (copy.kind === 'rule') replacement.push(...copy.nodes)
      else replacement.push(copy)
    }
    ctx.replaceWith(replacement)
    return WalkAction.Skip
  })
}
