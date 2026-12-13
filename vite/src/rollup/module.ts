// A module as the bundler sees it: its top-level statements, what each one
// declares and references, its imports and exports, and whether running it
// does anything observable. Linking turns every reference into a Variable,
// one object per binding in the whole bundle, however many modules import it
// and under whatever local names.

import path from 'node:path'
import { type Program, parse } from 'acorn'
import { type AnyNode, cleanUrl, makeLegalIdentifier, walk } from '../utils.ts'
import { type ScopeAnalysis, analyzeScopes } from './scope.ts'

export type VariableKind =
  | 'local' //      a top-level declaration
  | 'namespace' //  `import * as ns`: an object built from the module's exports
  | 'cjs' //        `require_x`: a CommonJS module, wrapped in a function
  | 'cjs-import' // `import_x`: an ES module's view of a CommonJS module
  | 'external' //   imported from outside the bundle

export class Variable {
  included = false
  /** The name in the output, after every top-level name in the bundle was made unique. */
  finalName: string
  /** Modules with a reference to this variable: its new name must not be shadowed there. */
  readonly referencedFrom = new Set<Module>()
  statement: Statement | null = null
  readonly kind: VariableKind
  readonly module: Module | ExternalModule
  /** The local name, the imported name for an external, or a key such as `*cjs`. */
  readonly name: string

  constructor(kind: VariableKind, module: Module | ExternalModule, name: string, suggestedName: string) {
    this.kind = kind
    this.module = module
    this.name = name
    this.finalName = suggestedName
  }
}

/** What an identifier means: a variable, or a property of one (`import_react.useState`). */
export interface Binding {
  variable: Variable
  member?: string
}

export interface Statement {
  node: AnyNode
  /** Top-level names this statement declares. */
  declares: string[]
  /** Top-level names it reads, resolved to variables when the graph is linked. */
  refNames: Set<string>
  bindings: Binding[]
  hasSideEffects: boolean
  included: boolean
  kind: 'code' | 'cjs-wrapper' | 'cjs-import' | 'namespace'
}

export class ExternalModule {
  readonly variables = new Map<string, Variable>()
  used = false
  readonly id: string
  constructor(id: string) {
    this.id = id
  }

  /** `localName`: what the first importer called it, a better name than the module's. */
  getVariable(name: string, localName?: string): Variable {
    let variable = this.variables.get(name)
    if (!variable) {
      const base = makeLegalIdentifier(this.id.split('/').at(-1)!)
      const suggested = name === '*' || name === 'default' ? (localName ?? base) : name
      variable = new Variable('external', this, name, suggested)
      this.variables.set(name, variable)
    }
    return variable
  }
}

type Export = { local: string } | { source: string; name: string }

/** The name a module's file suggests: `src/button.ts` → button, `react/index.js` → react. */
export function baseName(id: string): string {
  const file = cleanUrl(id)
  const base = path.basename(file).replace(/\.[^.]*$/, '')
  return makeLegalIdentifier(base === 'index' ? path.basename(path.dirname(file)) : base)
}

const nameOf = (node: AnyNode): string => (node.type === 'Identifier' ? node.name : node.value)

export class Module {
  readonly ast: Program
  readonly isCommonJS: boolean
  readonly statements: Statement[] = []
  /** local name → what it imports (`'default'`, `'*'` or a name) and from where */
  readonly imports = new Map<string, { source: string; name: string }>()
  readonly exports = new Map<string, Export>()
  readonly starExports: string[] = []
  /** Every specifier this module loads statically: imports, re-exports, requires. */
  readonly sources = new Set<string>()
  readonly dynamicImports: { node: AnyNode; source: string }[] = []
  readonly requires: { node: AnyNode; source: string }[] = []
  readonly resolvedIds = new Map<string, Module | ExternalModule>()
  readonly scope: ScopeAnalysis | null = null
  readonly declaredBy = new Map<string, Statement>()
  readonly variables = new Map<string, Variable>()
  /** Names the module's identifiers mean, after linking. */
  readonly bindings = new Map<string, Binding>()
  isIncluded = false
  sideEffectsIncluded = false
  execIndex = -1
  private readonly importNodes: { node: AnyNode; source: string }[] = []
  private readonly pureCommentEnds = new Set<number>()
  readonly defaultName: string
  readonly id: string
  readonly code: string
  /** From the package.json's `sideEffects`, through the resolve hook. */
  readonly moduleSideEffects: boolean

  constructor(id: string, code: string, moduleSideEffects = true) {
    this.id = id
    this.code = code
    this.moduleSideEffects = moduleSideEffects
    this.defaultName = `${baseName(id)}_default`
    this.ast = parse(code, {
      ecmaVersion: 'latest',
      sourceType: 'module',
      onComment: (_block, text, _start, end) => {
        if (/[#@]__PURE__/.test(text)) this.pureCommentEnds.add(end)
      },
    })
    const hasModuleSyntax = this.ast.body.some(
      (node) => node.type === 'ImportDeclaration' || node.type.startsWith('Export'),
    )
    this.isCommonJS = !hasModuleSyntax && /\b(?:module\.exports|exports\.\w|require\s*\()/.test(code)
    walk(this.ast, (node) => {
      if (node.type === 'ImportExpression' && node.source.type === 'Literal') {
        this.dynamicImports.push({ node: node.source, source: node.source.value })
      }
      if (
        this.isCommonJS &&
        node.type === 'CallExpression' &&
        node.callee.type === 'Identifier' &&
        node.callee.name === 'require' &&
        node.arguments[0]?.type === 'Literal'
      ) {
        this.requires.push({ node, source: node.arguments[0].value })
        this.sources.add(node.arguments[0].value)
      }
    })
    if (this.isCommonJS) {
      // The whole file is one statement: `var require_x = __commonJS(...)`.
      const wrapper = this.addStatement(this.ast as AnyNode, false, 'cjs-wrapper')
      wrapper.declares.push('*cjs')
      this.declaredBy.set('*cjs', wrapper)
    } else {
      this.scope = analyzeScopes(this.ast)
      this.analyzeESM(this.scope)
    }
  }

  private addStatement(node: AnyNode, hasSideEffects: boolean, kind: Statement['kind'] = 'code') {
    const statement: Statement = {
      node,
      declares: [],
      refNames: new Set(),
      bindings: [],
      hasSideEffects,
      included: false,
      kind,
    }
    this.statements.push(statement)
    return statement
  }

  private analyzeESM(scope: ScopeAnalysis): void {
    for (const node of this.ast.body as AnyNode[]) {
      switch (node.type) {
        case 'ImportDeclaration': {
          const source = node.source.value
          this.sources.add(source)
          this.importNodes.push({ node, source })
          for (const s of node.specifiers) {
            const name =
              s.type === 'ImportDefaultSpecifier' ? 'default'
              : s.type === 'ImportNamespaceSpecifier' ? '*'
              : nameOf(s.imported)
            this.imports.set(s.local.name, { source, name })
          }
          break
        }
        case 'ExportNamedDeclaration':
          if (node.source) {
            this.sources.add(node.source.value)
            for (const s of node.specifiers) {
              this.exports.set(nameOf(s.exported), { source: node.source.value, name: nameOf(s.local) })
            }
          } else if (node.declaration) {
            const declaration = node.declaration
            this.addStatement(node, this.statementHasSideEffects(declaration))
            const ids =
              declaration.type === 'VariableDeclaration'
                ? scope.moduleDecls.filter((d) => d.node.start >= node.start && d.node.end <= node.end)
                : [{ name: declaration.id.name }]
            for (const { name } of ids) this.exports.set(name, { local: name })
          } else {
            for (const s of node.specifiers) this.exports.set(nameOf(s.exported), { local: s.local.name })
          }
          break
        case 'ExportDefaultDeclaration': {
          const d = node.declaration
          const named = (d.type === 'FunctionDeclaration' || d.type === 'ClassDeclaration') && d.id
          const local = named ? d.id.name : this.defaultName
          const statement = this.addStatement(
            node,
            d.type === 'FunctionDeclaration' ? false
            : d.type === 'ClassDeclaration' ? !this.isPureClass(d)
            : !this.isPure(d),
          )
          if (!named) statement.declares.push(local)
          this.exports.set('default', { local })
          break
        }
        case 'ExportAllDeclaration':
          this.sources.add(node.source.value)
          if (node.exported) this.exports.set(nameOf(node.exported), { source: node.source.value, name: '*' })
          else this.starExports.push(node.source.value)
          break
        default:
          this.addStatement(node, this.statementHasSideEffects(node))
      }
    }

    // Give each declaration and reference to its top-level statement.
    const statementAt = (pos: number) =>
      this.statements.find((s) => s.node.start <= pos && pos < s.node.end)
    for (const decl of scope.moduleDecls) statementAt(decl.node.start)?.declares.push(decl.name)
    for (const ref of scope.moduleRefs) statementAt(ref.node.start)?.refNames.add(ref.name)
    for (const statement of this.statements) {
      for (const name of statement.declares) this.declaredBy.set(name, statement)
    }
  }

  // ─── Side effects ──────────────────────────────────────────────────────────
  //
  // A statement with no side effects is kept only if something needed uses
  // what it declares. Anything not provably pure counts as a side effect:
  // a call, an assignment, a property read (it may run a getter). A call
  // marked /*#__PURE__*/ is trusted.

  private statementHasSideEffects(node: AnyNode): boolean {
    switch (node.type) {
      case 'FunctionDeclaration':
      case 'EmptyStatement':
        return false
      case 'ClassDeclaration':
        return !this.isPureClass(node)
      case 'VariableDeclaration':
        return !node.declarations.every((d: AnyNode) => this.isPure(d.init))
      default:
        return true
    }
  }

  private isPure(node: AnyNode | null): boolean {
    if (!node) return true
    switch (node.type) {
      case 'Literal':
      case 'Identifier':
      case 'ThisExpression':
      case 'FunctionExpression':
      case 'ArrowFunctionExpression':
        return true
      case 'ClassExpression':
        return this.isPureClass(node)
      case 'TemplateLiteral':
        return node.expressions.every((e: AnyNode) => this.isPure(e))
      case 'ArrayExpression':
        return node.elements.every((e: AnyNode | null) => !e || (e.type !== 'SpreadElement' && this.isPure(e)))
      case 'ObjectExpression':
        return node.properties.every(
          (p: AnyNode) => p.type === 'Property' && (!p.computed || this.isPure(p.key)) && this.isPure(p.value),
        )
      case 'UnaryExpression':
        return node.operator !== 'delete' && this.isPure(node.argument)
      case 'BinaryExpression':
      case 'LogicalExpression':
        return this.isPure(node.left) && this.isPure(node.right)
      case 'ConditionalExpression':
        return this.isPure(node.test) && this.isPure(node.consequent) && this.isPure(node.alternate)
      case 'SequenceExpression':
        return node.expressions.every((e: AnyNode) => this.isPure(e))
      case 'CallExpression':
      case 'NewExpression':
        return this.isPureAnnotated(node) && node.arguments.every((a: AnyNode) => this.isPure(a))
      default:
        return false
    }
  }

  private isPureClass(node: AnyNode): boolean {
    return (
      this.isPure(node.superClass) &&
      node.body.body.every(
        (member: AnyNode) =>
          member.type !== 'StaticBlock' &&
          (!member.computed || this.isPure(member.key)) &&
          (!member.static || member.type !== 'PropertyDefinition' || this.isPure(member.value)),
      )
    )
  }

  /** Is there a /*#__PURE__*\/ comment right before this node? */
  private isPureAnnotated(node: AnyNode): boolean {
    let i = node.start
    while (i > 0 && /\s/.test(this.code[i - 1]!)) i--
    return this.pureCommentEnds.has(i)
  }

  // ─── Linking ───────────────────────────────────────────────────────────────

  getVariable(name: string): Variable {
    let variable = this.variables.get(name)
    if (!variable) {
      const statement = this.declaredBy.get(name)
      if (!statement) throw new Error(`"${name}" is not defined in ${this.id}`)
      const kind = name === '*' ? 'namespace' : name === '*cjs' ? 'cjs' : 'local'
      const suggested =
        kind === 'namespace' ? baseName(this.id)
        : kind === 'cjs' ? `require_${baseName(this.id)}`
        : name
      variable = new Variable(kind, this, name, suggested)
      variable.statement = statement
      this.variables.set(name, variable)
    }
    return variable
  }

  getNamespace(): Variable {
    if (!this.declaredBy.has('*')) {
      // The namespace object is rendered after the module's own code.
      this.declaredBy.set('*', this.addStatement(this.ast as AnyNode, false, 'namespace'))
    }
    return this.getVariable('*')
  }

  /** Every name `import * as ns` would see, `export *` included. */
  getExportNames(seen = new Set<Module>()): string[] {
    seen.add(this)
    const names = new Set(this.exports.keys())
    for (const source of this.starExports) {
      const dep = this.resolvedIds.get(source)
      if (!(dep instanceof Module) || seen.has(dep)) continue
      for (const name of dep.getExportNames(seen)) if (name !== 'default') names.add(name)
    }
    return [...names]
  }

  /** What a local name means: a declaration here, or an import followed to its source. */
  traceLocal(name: string): Binding {
    const imported = this.imports.get(name)
    if (!imported) return { variable: this.getVariable(name) }
    const dep = this.resolvedIds.get(imported.source)!
    if (dep instanceof ExternalModule) return { variable: dep.getVariable(imported.name, name) }
    if (dep.isCommonJS) {
      const variable = this.variables.get(`*import:${imported.source}`)!
      return imported.name === '*' ? { variable } : { variable, member: imported.name }
    }
    if (imported.name === '*') return { variable: dep.getNamespace() }
    return dep.traceExport(imported.name, this.id)
  }

  /** What an exported name means, through re-exports and `export *`. */
  traceExport(name: string, importer: string): Binding {
    const found = this.findExport(name, new Set())
    if (!found) throw new Error(`"${name}" is not exported by "${this.id}", imported by "${importer}"`)
    return found
  }

  private findExport(name: string, seen: Set<Module>): Binding | null {
    if (this.isCommonJS) throw new Error(`Re-exporting from a CommonJS module is not supported: ${this.id}`)
    const exported = this.exports.get(name)
    if (exported) {
      if ('local' in exported) return this.traceLocal(exported.local)
      const dep = this.resolvedIds.get(exported.source)!
      if (dep instanceof ExternalModule) return { variable: dep.getVariable(exported.name) }
      if (exported.name === '*') return { variable: dep.getNamespace() }
      return dep.traceExport(exported.name, this.id)
    }
    if (name === 'default') return null // `export *` never re-exports a default
    for (const source of this.starExports) {
      const dep = this.resolvedIds.get(source)
      if (dep instanceof Module && !seen.has(dep)) {
        seen.add(dep)
        const found = dep.findExport(name, seen)
        if (found) return found
      }
    }
    return null
  }

  /**
   * An import from a CommonJS module becomes `var import_x = __toESM(require_x())`.
   * Runs for every module before any is linked: other modules may trace a
   * re-export to this variable.
   */
  prepareCommonJSImports(): void {
    for (const { node, source } of this.importNodes) {
      const dep = this.resolvedIds.get(source)
      const key = `*import:${source}`
      if (!(dep instanceof Module) || !dep.isCommonJS || this.declaredBy.has(key)) continue
      const statement = this.addStatement(node, true, 'cjs-import')
      statement.declares.push(key)
      statement.bindings.push({ variable: dep.getVariable('*cjs') })
      this.declaredBy.set(key, statement)
      const variable = new Variable('cjs-import', this, key, `import_${baseName(dep.id)}`)
      variable.statement = statement
      this.variables.set(key, variable)
    }
  }

  /** Resolve every statement's references. Runs once every module is loaded. */
  link(): void {
    if (this.isCommonJS) {
      for (const { source } of this.requires) {
        const dep = this.resolvedIds.get(source)
        if (dep instanceof ExternalModule) continue
        if (!dep?.isCommonJS) throw new Error(`require() of an ES module is not supported: ${source} in ${this.id}`)
        this.statements[0]!.bindings.push({ variable: dep.getVariable('*cjs') })
      }
    }
    for (const statement of this.statements) {
      for (const name of statement.refNames) {
        const binding = this.traceLocal(name)
        this.bindings.set(name, binding)
        statement.bindings.push(binding)
      }
    }
    for (const statement of this.statements) {
      for (const { variable } of statement.bindings) variable.referencedFrom.add(this)
    }
  }

  // ─── Tree shaking ──────────────────────────────────────────────────────────

  includeStatement(statement: Statement): void {
    if (statement.included) return
    statement.included = true
    this.isIncluded = true
    for (const { variable } of statement.bindings) includeVariable(variable)
  }

  /**
   * Keep every statement with a side effect. A package marked
   * `"sideEffects": false` gets this only once something else made it needed.
   */
  includeSideEffects(): boolean {
    if (this.sideEffectsIncluded || (!this.moduleSideEffects && !this.isIncluded)) return false
    this.sideEffectsIncluded = true
    for (const statement of this.statements) if (statement.hasSideEffects) this.includeStatement(statement)
    return true
  }
}

/** Mark a variable as used, and with it the statement that declares it. */
export function includeVariable(variable: Variable): void {
  if (variable.included) return
  variable.included = true
  const module = variable.module
  if (module instanceof ExternalModule) {
    module.used = true
    return
  }
  if (variable.kind === 'namespace') {
    for (const name of module.getExportNames()) includeVariable(module.traceExport(name, module.id).variable)
  }
  module.includeStatement(variable.statement!)
}
