/**
 * `@utility`: utilities written in CSS.
 *
 *   @utility content-auto { content-visibility: auto; }       static
 *
 *   @utility tab-* {                                          functional
 *     tab-size: --value(--tab-size-*, integer, [integer]);
 *   }
 *
 * `--value(...)` lists, in order, the ways the candidate's value may be
 * read: a theme namespace (`--tab-size-*`), a bare type (`integer`,
 * `number`, `percentage`), an arbitrary value of some type (`[integer]`,
 * `[*]` for anything), or a literal (`'auto'`). The first that matches
 * wins. A declaration whose `--value()` matches nothing is dropped, and if
 * no `--value()` matched at all the candidate is not this utility.
 * `--modifier(...)` reads the part after `/` the same way.
 */
import { cloneAstNode, walk, WalkAction, type AstNode, type AtRule } from './ast.ts'
import type { CandidateModifier, ArbitraryUtilityValue, NamedUtilityValue } from './candidate.ts'
import type { DesignSystem } from './design-system.ts'
import { inferDataType, isPositiveInteger, isValidSpacingMultiplier, type DataType } from './utils/infer-data-type.ts'
import { segment } from './utils/segment.ts'

const BARE_VALUE_TYPES = ['number', 'integer', 'percentage']

/** Registers an `@utility` rule; `apply` resolves `@apply` inside its body. */
export function registerCssUtility(node: AtRule, ds: DesignSystem, apply: (ast: AstNode[]) => void): void {
  const name = node.params.trim()
  if (/^-?[a-z][\w-]*-\*$/.test(name)) {
    ds.utilities.functional(name.slice(0, -2), (candidate) => {
      const body = node.nodes.map(cloneAstNode)
      let usedValue = false
      let resolvedValue = false
      let usedModifier = false
      let resolvedModifier = false
      walk(body, (child, ctx) => {
        if (child.kind !== 'declaration' || child.value === undefined) return
        let drop = false
        child.value = replaceFunctions(child.value, (fn, args) => {
          const isValue = fn === '--value'
          if (isValue) usedValue = true
          else usedModifier = true
          const resolved = resolve(isValue ? candidate.value : candidate.modifier, args, ds)
          if (resolved === null) {
            drop = true
            return null
          }
          if (isValue) resolvedValue = true
          else resolvedModifier = true
          return resolved
        })
        if (drop) ctx.replaceWith([])
        return WalkAction.Skip
      })
      if (!usedValue || !resolvedValue) return null
      // `tab-4/2` with no `--modifier()` to read the `2` is not this utility.
      if (candidate.modifier && !resolvedModifier) return null
      apply(body)
      return body
    })
    return
  }
  if (/^-?[a-z@][\w-]*$/.test(name)) {
    ds.utilities.static(name, () => {
      const body = node.nodes.map(cloneAstNode)
      apply(body)
      return body
    })
    return
  }
  throw new Error(`\`@utility ${name}\` defines an invalid utility name.`)
}

/** Replaces each `--value(...)`/`--modifier(...)` call; a `null` from `fn` aborts the whole value. */
function replaceFunctions(value: string, fn: (name: string, args: string[]) => string | null): string {
  const match = /--(value|modifier)\(/.exec(value)
  if (!match) return value
  let depth = 0
  let end = match.index + match[0].length
  for (; end < value.length; end++) {
    if (value[end] === '(') depth++
    else if (value[end] === ')' && depth-- === 0) break
  }
  const args = segment(value.slice(match.index + match[0].length, end), ',').map((a) => a.trim())
  const replacement = fn(`--${match[1]}`, args)
  if (replacement === null) return value
  return value.slice(0, match.index) + replacement + replaceFunctions(value.slice(end + 1), fn)
}

function resolve(
  value: ArbitraryUtilityValue | NamedUtilityValue | CandidateModifier | null,
  args: string[],
  ds: DesignSystem,
): string | null {
  if (value === null) return null
  for (const arg of args) {
    if (value.kind === 'named') {
      // A literal: `--value('auto', 'none')`.
      if ((arg[0] === '"' || arg[0] === "'") && arg.at(-1) === arg[0]) {
        if (arg.slice(1, -1) === value.value) return value.value
        continue
      }
      // A namespace: `--value(--tab-size-*)` reads `--tab-size-4`.
      if (arg.startsWith('--')) {
        const resolved = ds.theme.resolve(value.value, [arg.replace(/-\*$/, '') as `--${string}`])
        if (resolved !== null) return resolved
        continue
      }
      // A bare value: `--value(integer)` accepts `tab-4`.
      if (BARE_VALUE_TYPES.includes(arg)) {
        if (arg === 'integer' && isPositiveInteger(value.value)) return value.value
        if (arg === 'number' && isValidSpacingMultiplier(value.value)) return value.value
        if (arg === 'percentage' && value.value.endsWith('%') && isPositiveInteger(value.value.slice(0, -1))) return value.value
      }
      continue
    }
    // Arbitrary: `--value([integer])` accepts `tab-[7]`, `--value([*])` anything.
    if (arg[0] === '[' && arg.at(-1) === ']') {
      const type = arg.slice(1, -1)
      if (type === '*') return value.value
      const hint = 'dataType' in value ? value.dataType : null
      if (hint !== null ? hint === type : inferDataType(value.value, [type as DataType]) !== null) return value.value
    }
  }
  return null
}
