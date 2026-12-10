/**
 * A CSS syntax tree small enough to build by hand.
 *
 * Tailwind does not use PostCSS internally. It has its own tree with five
 * node kinds, because every utility and every variant *builds* CSS: a
 * utility returns declarations, a variant wraps them in a rule or an
 * at-rule. Nesting is kept: `&:hover` stays inside its class, and the
 * output is nested CSS. (The PostCSS and Vite plugins then run Lightning
 * CSS, which flattens it for older browsers.)
 */
export interface StyleRule {
  kind: 'rule'
  selector: string
  nodes: AstNode[]
}

export interface AtRule {
  kind: 'at-rule'
  /** With the `@`: `@media`. */
  name: string
  params: string
  nodes: AstNode[]
}

export interface Declaration {
  kind: 'declaration'
  property: string
  /** `undefined` drops the declaration: a utility may leave one out. */
  value: string | undefined
  important: boolean
}

export interface Comment {
  kind: 'comment'
  value: string
}

/** Hoisted to the top level of the output, wherever it was built: how a utility adds an `@property`. */
export interface AtRoot {
  kind: 'at-root'
  nodes: AstNode[]
}

export type AstNode = StyleRule | AtRule | Declaration | Comment | AtRoot
export type Rule = StyleRule | AtRule

export const styleRule = (selector: string, nodes: AstNode[] = []): StyleRule => ({ kind: 'rule', selector, nodes })
export const atRule = (name: string, params = '', nodes: AstNode[] = []): AtRule => ({ kind: 'at-rule', name, params, nodes })
export const decl = (property: string, value: string | undefined, important = false): Declaration => ({ kind: 'declaration', property, value, important })
export const comment = (value: string): Comment => ({ kind: 'comment', value })
export const atRoot = (nodes: AstNode[]): AtRoot => ({ kind: 'at-root', nodes })

/** A rule from a selector string: `@media (hover: hover)` becomes an at-rule, anything else a style rule. */
export function rule(selector: string, nodes: AstNode[] = []): Rule {
  if (selector[0] !== '@') return styleRule(selector, nodes)
  const space = selector.search(/[\s(]/)
  if (space === -1) return atRule(selector, '', nodes)
  return atRule(selector.slice(0, space), selector.slice(space).trim(), nodes)
}

export function cloneAstNode<T extends AstNode>(node: T): T {
  return structuredClone(node)
}

// ── Walking ────────────────────────────────────────────────────────────

export const WalkAction = { Continue: 0, Skip: 1, Stop: 2 } as const
type WalkResult = (typeof WalkAction)[keyof typeof WalkAction] | void

export interface WalkContext {
  readonly parent: StyleRule | AtRule | AtRoot | null
  /** The ancestors, outermost first. */
  readonly path: readonly AstNode[]
  /** Replaces the node in its parent; the replacement is not visited. */
  replaceWith(nodes: AstNode | AstNode[]): void
}

/** Visits every node depth-first. Returns true if a visitor stopped the walk. */
export function walk(
  ast: AstNode[],
  visit: (node: AstNode, ctx: WalkContext) => WalkResult,
  parent: StyleRule | AtRule | AtRoot | null = null,
  path: AstNode[] = [],
): boolean {
  for (let i = 0; i < ast.length; i++) {
    const node = ast[i]!
    let replacedWith = -1
    const action = visit(node, {
      parent,
      path,
      replaceWith(nodes) {
        const list = Array.isArray(nodes) ? nodes : [nodes]
        ast.splice(i, 1, ...list)
        replacedWith = list.length
      },
    })
    if (action === WalkAction.Stop) return true
    if (replacedWith !== -1) {
      i += replacedWith - 1
      continue
    }
    if (action === WalkAction.Skip || !('nodes' in node)) continue
    if (walk(node.nodes, visit, node, [...path, node])) return true
  }
  return false
}

// ── Printing ───────────────────────────────────────────────────────────

/** At-rules that are statements, printed with `;` when they have no block. */
const STATEMENTS = new Set(['@import', '@charset', '@namespace', '@layer'])

/**
 * The tree as it will be printed: `@tailwind utilities` replaced by what it
 * holds, empty rules dropped, declarations without a value dropped, and
 * every `at-root` node moved to the end, once.
 */
export function optimizeAst(ast: AstNode[]): AstNode[] {
  const hoisted = new Map<string, AstNode>()
  function optimize(nodes: AstNode[]): AstNode[] {
    const out: AstNode[] = []
    for (const node of nodes) {
      switch (node.kind) {
        case 'declaration':
          if (node.value !== undefined) out.push({ ...node })
          break
        case 'comment':
          out.push(node)
          break
        case 'at-root':
          for (const child of optimize(node.nodes)) hoisted.set(toCss([child]), child)
          break
        case 'rule': {
          const children = optimize(node.nodes)
          if (children.length > 0) out.push({ ...node, nodes: children })
          break
        }
        case 'at-rule': {
          if (node.name === '@tailwind') {
            out.push(...optimize(node.nodes))
            break
          }
          const children = optimize(node.nodes)
          if (children.length > 0 || STATEMENTS.has(node.name) || node.nodes.length === 0) out.push({ ...node, nodes: children })
          break
        }
      }
    }
    return out
  }
  const result = optimize(ast)
  return [...result, ...hoisted.values()]
}

export function toCss(ast: AstNode[]): string {
  let css = ''
  function print(node: AstNode, indent: string): void {
    switch (node.kind) {
      case 'declaration':
        if (node.value !== undefined) css += `${indent}${node.property}: ${node.value}${node.important ? ' !important' : ''};\n`
        break
      case 'comment':
        css += `${indent}/*${node.value}*/\n`
        break
      case 'rule':
        css += `${indent}${node.selector} {\n`
        for (const child of node.nodes) print(child, `${indent}  `)
        css += `${indent}}\n`
        break
      case 'at-rule': {
        const head = node.params ? `${node.name} ${node.params}` : node.name
        if (node.nodes.length === 0) {
          css += `${indent}${head}${STATEMENTS.has(node.name) || node.name === '@tailwind' ? ';' : ' {\n' + indent + '}'}\n`
          break
        }
        css += `${indent}${head} {\n`
        for (const child of node.nodes) print(child, `${indent}  `)
        css += `${indent}}\n`
        break
      }
      case 'at-root':
        for (const child of node.nodes) print(child, indent)
        break
    }
  }
  for (const node of ast) print(node, '')
  return css
}
