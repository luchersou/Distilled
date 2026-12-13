// Scope analysis: for every identifier in a module, which declaration does it
// mean? The bundler needs exactly one answer per identifier, for two reasons:
//
//   tree shaking  a statement is needed if it declares something that a
//                 needed statement *references*: references must be told
//                 apart from properties, labels and shadowing locals
//   scope hoisting all modules end up in one scope, so top-level names get
//                 renamed, and only the identifiers that mean *that* binding
//                 may be rewritten
//
// Two passes, because `var` and function declarations are hoisted: a
// reference can appear before its declaration. Pass 1 declares every name in
// its scope; pass 2 resolves every reference by walking up the scope chain.

import type { Program } from 'acorn'
import { type AnyNode, walk } from '../utils.ts'

class Scope {
  readonly names = new Set<string>()
  readonly parent: Scope | null
  /** Function and module scopes collect `var`s; block scopes do not. */
  readonly isFunction: boolean

  constructor(parent: Scope | null, isFunction: boolean) {
    this.parent = parent
    this.isFunction = isFunction
  }

  varScope(): Scope {
    let scope: Scope = this
    while (!scope.isFunction) scope = scope.parent!
    return scope
  }
  find(name: string): Scope | null {
    let scope: Scope | null = this
    while (scope && !scope.names.has(name)) scope = scope.parent
    return scope
  }
}

export interface IdentifierUse {
  node: AnyNode
  name: string
  /** `{ a }`: renaming `a` must write `{ a: b }`. */
  shorthand: boolean
}

export interface ScopeAnalysis {
  /** Identifiers that refer to a top-level binding (declared or imported). */
  moduleRefs: IdentifierUse[]
  /** Identifiers that declare a top-level binding (imports excluded). */
  moduleDecls: IdentifierUse[]
  /** Every name declared inside a function or block: renaming must avoid them. */
  innerNames: Set<string>
  /** Names read but declared nowhere: `console`, `document`... */
  globals: Set<string>
}

/** The identifiers a binding pattern declares: `{ a, b: [c, ...d] = [] }` → a, c, d. */
function patternIds(pattern: AnyNode, out: IdentifierUse[] = [], shorthand = false): IdentifierUse[] {
  switch (pattern.type) {
    case 'Identifier':
      out.push({ node: pattern, name: pattern.name, shorthand })
      break
    case 'ObjectPattern':
      for (const prop of pattern.properties) {
        if (prop.type === 'RestElement') patternIds(prop.argument, out)
        else patternIds(prop.value, out, prop.shorthand)
      }
      break
    case 'ArrayPattern':
      for (const element of pattern.elements) if (element) patternIds(element, out)
      break
    case 'AssignmentPattern':
      patternIds(pattern.left, out, shorthand)
      break
    case 'RestElement':
      patternIds(pattern.argument, out)
      break
  }
  return out
}

const isFunctionNode = (node: AnyNode) =>
  node.type === 'FunctionDeclaration' ||
  node.type === 'FunctionExpression' ||
  node.type === 'ArrowFunctionExpression'

/** Is this identifier read as a variable, rather than being a name of something else? */
function isReference(node: AnyNode, parent: AnyNode | null): boolean {
  if (!parent) return true
  switch (parent.type) {
    case 'MemberExpression':
      return parent.computed || parent.object === node // `a.b`: only `a`
    case 'Property':
    case 'MethodDefinition':
    case 'PropertyDefinition':
      return parent.computed || parent.value === node // `{ a: b }`: only `b`
    case 'LabeledStatement':
    case 'BreakStatement':
    case 'ContinueStatement':
    case 'MetaProperty': // import.meta
    case 'ImportSpecifier':
    case 'ImportDefaultSpecifier':
    case 'ImportNamespaceSpecifier':
    case 'ExportSpecifier': // exports are linked by name, not through scopes
    case 'ExportAllDeclaration':
      return false
  }
  return true
}

export function analyzeScopes(ast: Program): ScopeAnalysis {
  const moduleScope = new Scope(null, true)
  const scopes = new WeakMap<AnyNode, Scope>()
  const declarations = new Set<AnyNode>()
  const moduleDecls: IdentifierUse[] = []
  const innerNames = new Set<string>()

  const declare = (scope: Scope, ids: IdentifierUse[], isImport = false) => {
    for (const id of ids) {
      scope.names.add(id.name)
      declarations.add(id.node)
      if (scope !== moduleScope) innerNames.add(id.name)
      else if (!isImport) moduleDecls.push(id)
    }
  }

  // Pass 1: create scopes and declare names.
  let current = moduleScope
  scopes.set(ast as AnyNode, moduleScope)
  walk(
    ast,
    (node, parent) => {
      if (isFunctionNode(node)) {
        if (node.type === 'FunctionDeclaration' && node.id) declare(current, patternIds(node.id))
        current = new Scope(current, true)
        scopes.set(node, current)
        if (node.type === 'FunctionExpression' && node.id) declare(current, patternIds(node.id))
        for (const param of node.params) declare(current, patternIds(param))
      } else if (node.type === 'BlockStatement' && parent && isFunctionNode(parent)) {
        // A function's body shares the scope of its parameters.
      } else if (
        node.type === 'BlockStatement' ||
        node.type === 'ForStatement' ||
        node.type === 'ForInStatement' ||
        node.type === 'ForOfStatement' ||
        node.type === 'SwitchStatement' ||
        node.type === 'CatchClause' ||
        node.type === 'ClassExpression'
      ) {
        current = new Scope(current, false)
        scopes.set(node, current)
        if (node.type === 'CatchClause' && node.param) declare(current, patternIds(node.param))
        if (node.type === 'ClassExpression' && node.id) declare(current, patternIds(node.id))
      } else if (node.type === 'ClassDeclaration' && node.id) {
        declare(current, patternIds(node.id))
      } else if (node.type === 'VariableDeclaration') {
        const scope = node.kind === 'var' ? current.varScope() : current
        for (const declarator of node.declarations) declare(scope, patternIds(declarator.id))
      } else if (node.type === 'ImportDeclaration') {
        declare(moduleScope, node.specifiers.map((s: AnyNode) => patternIds(s.local)[0]!), true)
      }
    },
    (node) => {
      if (scopes.has(node) && node.type !== 'Program') current = current.parent!
    },
  )

  // Pass 2: resolve every reference.
  const moduleRefs: IdentifierUse[] = []
  const globals = new Set<string>()
  const stack: Scope[] = []
  walk(
    ast,
    (node, parent) => {
      const scope = scopes.get(node)
      if (scope) stack.push(scope)
      if (node.type !== 'Identifier' || declarations.has(node) || !isReference(node, parent)) return
      const found = stack.at(-1)!.find(node.name)
      const shorthand = parent?.type === 'Property' && parent.shorthand && parent.value === node
      if (found === moduleScope) moduleRefs.push({ node, name: node.name, shorthand })
      else if (!found) globals.add(node.name)
    },
    (node) => {
      if (scopes.has(node)) stack.pop()
    },
  )

  return { moduleRefs, moduleDecls, innerNames, globals }
}
