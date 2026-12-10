/**
 * Tailwind CSS v4, as a compiler: CSS in, CSS out.
 *
 *   const compiler = await compile('@import "tailwindcss";')
 *   compiler.build(['flex', 'p-4', 'hover:bg-red-500'])   // → the stylesheet
 *
 * `compile` reads your CSS once. Everything that configures Tailwind is in
 * it: `@theme` (design tokens, which become both CSS variables and
 * utilities), `@utility`, `@custom-variant`, `@source`. There is no
 * JavaScript config.
 *
 * `build` takes the class names the scanner found and returns the full
 * stylesheet. It is incremental: candidates accumulate, and a build with
 * nothing new returns the previous result, which is what keeps a dev server
 * fast.
 */
import { atRule, decl, optimizeAst, rule, styleRule, toCss, walk, WalkAction, type AstNode, type AtRule, type StyleRule } from './ast.ts'
import { substituteAtApply } from './apply.ts'
import { compileCandidates } from './compile.ts'
import { parse } from './css-parser.ts'
import { substituteFunctions, substituteFunctionsInValue } from './css-functions.ts'
import { registerCssUtility } from './css-utility.ts'
import { buildDesignSystem, substituteAtVariant, type DesignSystem } from './design-system.ts'
import { expandBraces, type SourceEntry } from './scanner.ts'
import { BUILT_IN } from './stylesheets.ts'
import { Theme, ThemeOptions } from './theme.ts'
import { escape } from './utils/escape.ts'
import { segment } from './utils/segment.ts'

export interface CompileOptions {
  /** The directory of the CSS file: where relative `@import` and `@source` paths start. */
  base?: string
  /** Loads a stylesheet that is not built in (`@import "./buttons.css"`). */
  loadStylesheet?: (id: string, base: string) => Promise<{ content: string; base: string }>
}

export interface Compiler {
  build(candidates: Iterable<string>): string
  /** The `@source` entries: where the scanner should look. */
  sources: SourceEntry[]
  designSystem: DesignSystem
}

export async function compile(css: string, options: CompileOptions = {}): Promise<Compiler> {
  const base = options.base ?? '.'
  const ast = parse(css)
  const sourceBases = new Map<AstNode, string>()
  await substituteAtImports(ast, base, options.loadStylesheet, sourceBases)

  // ── Read the configuration out of the CSS ──────────────────────────
  const theme = new Theme()
  let themeRoot: StyleRule | null = null
  let utilitiesNode: AtRule | null = null
  const customVariants: AtRule[] = []
  const customUtilities: AtRule[] = []
  const sources: SourceEntry[] = []
  const inlineCandidates = new Set<string>()
  const ignoredCandidates = new Set<string>()

  walk(ast, (node, ctx) => {
    if (node.kind !== 'at-rule') return
    switch (node.name) {
      case '@theme': {
        const options = parseThemeOptions(node.params)
        for (const child of node.nodes) {
          if (child.kind === 'declaration' && child.property.startsWith('--') && child.value !== undefined) {
            theme.add(child.property, child.value, options)
          } else if (child.kind !== 'comment') {
            throw new Error('`@theme` blocks must only contain custom properties.')
          }
        }
        // Where the variables will be printed: the first `@theme`, as `:root, :host`.
        if (themeRoot === null && !(options & ThemeOptions.REFERENCE)) {
          themeRoot = styleRule(':root, :host')
          ctx.replaceWith(themeRoot)
        } else {
          ctx.replaceWith([])
        }
        return WalkAction.Skip
      }
      case '@custom-variant':
      case '@utility':
        if (ctx.parent !== null && !(ctx.parent.kind === 'at-rule' && ctx.parent.name === '@layer')) {
          throw new Error(`\`${node.name}\` cannot be nested.`)
        }
        ;(node.name === '@utility' ? customUtilities : customVariants).push(node)
        ctx.replaceWith([])
        return WalkAction.Skip
      case '@source': {
        const negated = node.params.startsWith('not ')
        const params = negated ? node.params.slice(4).trim() : node.params
        const inline = /^inline\((['"])(.*)\1\)$/.exec(params)
        if (inline) {
          // A safelist: classes generated whether or not they appear in your files.
          for (const pattern of segment(inline[2]!, ' ').filter(Boolean)) {
            for (const candidate of expandBraces(pattern)) (negated ? ignoredCandidates : inlineCandidates).add(candidate)
          }
        } else {
          sources.push({ base: sourceBases.get(node) ?? base, pattern: unquote(params), negated })
        }
        ctx.replaceWith([])
        return WalkAction.Skip
      }
      case '@tailwind':
        if (node.params === 'utilities') utilitiesNode = node
        return WalkAction.Skip
    }
  })

  // ── Build the design system, then extend it ────────────────────────
  const ds = buildDesignSystem(theme)
  for (const candidate of ignoredCandidates) ds.invalidCandidates.add(candidate)

  for (const node of customVariants) {
    // `@custom-variant theme-dark (&:where(.dark, .dark *));` or with a body containing `@slot`.
    const match = /^(@?[\w-]+)\s*(?:\((.*)\))?$/s.exec(node.params)
    if (!match) throw new Error(`Invalid \`@custom-variant\`: ${node.params}`)
    const [, name, selectors] = match
    if (selectors !== undefined) {
      if (node.nodes.length > 0) throw new Error(`\`@custom-variant ${name}\` cannot have both a selector and a body.`)
      ds.variants.fromAst(name!, segment(selectors, ',').map((s) => rule(s.trim(), [atRule('@slot')])))
    } else {
      ds.variants.fromAst(name!, node.nodes)
    }
  }
  for (const node of customUtilities) registerCssUtility(node, ds, (body) => substituteAtApply(body, ds))

  // ── Rewrite the rest of the CSS ────────────────────────────────────
  substituteFunctions(ast, theme)
  substituteAtApply(ast, ds)
  substituteAtVariant(ast, ds)

  // ── Building ───────────────────────────────────────────────────────
  const candidates = new Set(inlineCandidates)
  let previous: string | null = null

  return {
    sources,
    designSystem: ds,
    build(newCandidates) {
      let changed = previous === null
      for (const candidate of newCandidates) {
        if (candidates.has(candidate)) continue
        candidates.add(candidate)
        changed = true
      }
      if (!changed) return previous!

      if (utilitiesNode) (utilitiesNode as AtRule).nodes = compileCandidates(candidates, ds).astNodes
      if (themeRoot) (themeRoot as StyleRule).nodes = usedThemeVariables(ast, themeRoot, theme)
      previous = toCss(optimizeAst(ast))
      return previous
    },
  }
}

/**
 * Only the variables something uses are printed: a theme with 300 colors
 * costs nothing until a class uses one. "Uses" is transitive:
 * `--default-font-family: var(--font-sans)` keeps `--font-sans`.
 * `@theme static` prints a variable no matter what.
 */
function usedThemeVariables(ast: AstNode[], themeRoot: StyleRule, theme: Theme): AstNode[] {
  const pending: string[] = []
  const mark = (value: string) => {
    for (const match of value.matchAll(/var\(\s*(--[\w\\.-]+)/g)) {
      if (theme.markUsedVariable(match[1]!)) pending.push(match[1]!.replaceAll('\\', ''))
    }
  }
  walk(ast, (node) => {
    if (node === themeRoot) return WalkAction.Skip
    if (node.kind === 'declaration' && node.value) mark(node.value)
    else if (node.kind === 'at-rule') mark(node.params)
  })
  const resolved = (value: string) => substituteFunctionsInValue(value, theme)
  while (pending.length > 0) mark(resolved(theme.get(pending.pop()!) ?? ''))

  const nodes: AstNode[] = []
  for (const [key, { value, options }] of theme.values) {
    if (options & ThemeOptions.REFERENCE) continue
    if (!(options & (ThemeOptions.USED | ThemeOptions.STATIC))) continue
    nodes.push(decl(escape(key), resolved(value)))
  }
  return nodes
}

function parseThemeOptions(params: string): number {
  let options: number = ThemeOptions.NONE
  for (const word of params.split(/\s+/).filter(Boolean)) {
    if (word === 'inline') options |= ThemeOptions.INLINE
    else if (word === 'reference') options |= ThemeOptions.REFERENCE
    else if (word === 'default') options |= ThemeOptions.DEFAULT
    else if (word === 'static') options |= ThemeOptions.STATIC
    else throw new Error(`Unknown \`@theme\` option: \`${word}\``)
  }
  return options
}

/**
 * Inlines `@import`s, wrapping each in its `layer(...)`. `tailwindcss` and
 * the files it imports are built in; anything else goes to `loadStylesheet`.
 */
async function substituteAtImports(
  ast: AstNode[],
  base: string,
  load: CompileOptions['loadStylesheet'],
  sourceBases: Map<AstNode, string>,
): Promise<void> {
  const imports: Array<{ node: AtRule; parent: AstNode[] }> = []
  walk(ast, (node, ctx) => {
    if (node.kind === 'at-rule' && node.name === '@source') sourceBases.set(node, base)
    if (node.kind !== 'at-rule' || node.name !== '@import') return
    imports.push({ node, parent: ctx.parent ? ctx.parent.nodes : ast })
    return WalkAction.Skip
  })

  for (const { node, parent } of imports) {
    const match = /^(['"])(.*?)\1\s*(?:layer\(([^)]*)\))?\s*(.*)$/.exec(node.params)
    if (!match || match[2]!.startsWith('http') || match[4]) continue // `url(...)`, remote, or media-conditioned: left as is
    const id = match[2]!
    const layer = match[3]
    let loaded: { content: string; base: string }
    const builtIn = base === 'tailwindcss' && id.startsWith('./') ? `tailwindcss/${id.slice(2)}` : id
    if (BUILT_IN[builtIn] !== undefined) loaded = { content: BUILT_IN[builtIn]!, base: 'tailwindcss' }
    else if (load) loaded = await load(id, base)
    else throw new Error(`Could not resolve \`@import "${id}"\`.`)

    const nodes = parse(loaded.content)
    await substituteAtImports(nodes, loaded.base, load, sourceBases)
    const replacement = layer === undefined ? nodes : [atRule('@layer', layer, nodes)]
    parent.splice(parent.indexOf(node), 1, ...replacement)
  }
}

function unquote(value: string): string {
  return /^(['"]).*\1$/.test(value) ? value.slice(1, -1) : value
}

export { buildDesignSystem } from './design-system.ts'
export { extractCandidates, scanFiles, expandBraces } from './scanner.ts'
export { parse } from './css-parser.ts'
export { toCss } from './ast.ts'
