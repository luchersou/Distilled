// From a tree-shaken graph to output files.
//
//   splitting     every module goes to the chunk of the exact set of entries
//                 that reach it: a module only one entry needs travels with
//                 it; one shared by two lands in a chunk both import. A module
//                 already loaded by whoever calls import() does not count
//   deconflicting all modules of a chunk share one scope (scope hoisting), so
//                 every top-level name in the bundle is made unique
//   rendering     each module's code minus its imports, exports and unused
//                 statements, identifiers renamed; then the chunk's own
//                 imports and exports around them

import path from 'node:path'
import { type AnyNode, MagicString, getHash } from '../utils.ts'
import type { Graph } from './graph.ts'
import { type Binding, ExternalModule, Module, type Variable, baseName } from './module.ts'

const COMMONJS_HELPERS = {
  __commonJS:
    'var __commonJS = (cb, mod) => () => (mod || cb((mod = { exports: {} }).exports, mod), mod.exports);',
  __toESM: 'var __toESM = (mod) => (mod && mod.__esModule ? mod : Object.assign({ default: mod }, mod));',
}

/** Names the output itself uses, and names the runtime gives meaning to. */
const RESERVED = ['__commonJS', '__toESM', 'require', 'module', 'exports', 'arguments', 'undefined', 'eval']

export class Chunk {
  readonly modules: Module[] = []
  entryModule: Module | null = null
  isEntry = false
  isDynamicEntry = false
  /** Variables this chunk uses from other chunks, and those it gives them. */
  readonly imports = new Map<Chunk, Set<Variable>>()
  readonly exports = new Set<Variable>()
  /** Chunks that must run first, even if nothing is imported from them. */
  readonly dependencies = new Set<Chunk>()
  readonly dynamicImports = new Set<Chunk>()
  readonly externals = new Map<ExternalModule, Set<Variable>>()
  body = ''
  fileName = ''
  readonly index: number
  name: string

  constructor(index: number, name: string) {
    this.index = index
    this.name = name
  }

  get placeholder(): string {
    return `__CHUNK_${this.index}__`
  }
}

/** Assign modules to chunks by the set of entries that reach them. */
export function createChunks(
  entries: { name: string; module: Module }[],
  dynamicEntries: Module[],
  ordered: Module[],
): Map<Module, Chunk> {
  const roots = [...entries.map((e) => e.module), ...dynamicEntries]
  const staticDeps = (module: Module) =>
    [...module.sources].map((s) => module.resolvedIds.get(s)).filter((d): d is Module => d instanceof Module)
  const closure = (root: Module, skip = new Set<Module>()) => {
    const seen = new Set<Module>()
    const stack = [root]
    while (stack.length) {
      const module = stack.pop()!
      if (seen.has(module) || skip.has(module)) continue
      seen.add(module)
      stack.push(...staticDeps(module))
    }
    return seen
  }
  const closures = roots.map((root) => closure(root))

  // Modules already in memory whenever a dynamic entry can load: whoever
  // calls import() was loaded with them. They need not count for its chunk.
  const alreadyLoaded = (root: Module): Set<Module> => {
    const importers = ordered.filter((m) => m.dynamicImports.some((d) => m.resolvedIds.get(d.source) === root))
    let loaded = null as Set<Module> | null
    for (const importer of importers) {
      for (const c of closures.filter((c) => c.has(importer))) {
        loaded = loaded ? new Set([...loaded].filter((m: Module) => c.has(m))) : new Set(c)
      }
    }
    loaded?.delete(root)
    return loaded ?? new Set()
  }

  const reachedBy = new Map<Module, number[]>()
  roots.forEach((root, i) => {
    const skip = i < entries.length ? new Set<Module>() : alreadyLoaded(root)
    for (const module of closure(root, skip)) reachedBy.set(module, [...(reachedBy.get(module) ?? []), i])
  })

  const chunkOf = new Map<Module, Chunk>()
  const byKey = new Map<string, Chunk>()
  for (const module of ordered) {
    const key = reachedBy.get(module)!.join(',')
    let chunk = byKey.get(key)
    if (!chunk) {
      chunk = new Chunk(byKey.size, baseName(module.id))
      byKey.set(key, chunk)
    }
    chunk.modules.push(module)
    chunkOf.set(module, chunk)
  }
  for (const { name, module } of entries) {
    const chunk = chunkOf.get(module)!
    Object.assign(chunk, { name, isEntry: true, entryModule: chunk.entryModule ?? module })
  }
  for (const module of dynamicEntries) {
    const chunk = chunkOf.get(module)!
    chunk.isDynamicEntry = true
    chunk.entryModule ??= module
  }
  return chunkOf
}

/** What the chunks import from and export to each other. */
export function linkChunks(chunks: Chunk[], chunkOf: Map<Module, Chunk>): void {
  const use = (chunk: Chunk, variable: Variable) => {
    if (variable.module instanceof ExternalModule) {
      const used = chunk.externals.get(variable.module) ?? new Set()
      chunk.externals.set(variable.module, used.add(variable))
      return
    }
    const owner = chunkOf.get(variable.module)!
    if (owner === chunk) return
    const imported = chunk.imports.get(owner) ?? new Set()
    chunk.imports.set(owner, imported.add(variable))
    owner.exports.add(variable)
  }

  for (const chunk of chunks) {
    for (const module of chunk.modules) {
      if (!module.isIncluded) continue
      for (const statement of module.statements) {
        if (!statement.included) continue
        if (statement.kind === 'namespace') {
          for (const name of module.getExportNames()) use(chunk, module.traceExport(name, module.id).variable)
        }
        for (const { variable } of statement.bindings) use(chunk, variable)
      }
      for (const [source, dep] of module.resolvedIds) {
        const isDynamic = module.dynamicImports.some((d) => d.source === source)
        if (dep instanceof ExternalModule) {
          if (!isDynamic && !chunk.externals.has(dep)) chunk.externals.set(dep, new Set())
        } else if (chunkOf.get(dep) !== chunk) {
          if (isDynamic) chunk.dynamicImports.add(chunkOf.get(dep)!)
          if (module.sources.has(source)) chunk.dependencies.add(chunkOf.get(dep)!)
        }
      }
    }
    const entry = chunk.entryModule
    if (entry && !entry.isCommonJS) {
      for (const name of entry.getExportNames()) use(chunk, entry.traceExport(name, entry.id).variable)
    }
    if (entry?.isCommonJS) use(chunk, entry.getVariable('*cjs'))
  }
}

/**
 * Give every top-level name in the bundle a unique final name. First come,
 * first served, in execution order: a dependency keeps its names, and the
 * module that imports it gets `name$1`. A new name must also not be declared
 * in an inner scope of any module that refers to it, or it would be captured.
 */
export function deconflict(graph: Graph, ordered: Module[]): void {
  const used = new Set(RESERVED)
  for (const module of ordered) for (const name of module.scope?.globals ?? []) used.add(name)

  const assign = (variable: Variable) => {
    const base = variable.finalName
    let name = base
    for (let i = 1; isTaken(name, variable); i++) name = `${base}$${i}`
    used.add(name)
    variable.finalName = name
  }
  const isTaken = (name: string, variable: Variable) =>
    used.has(name) ||
    [...variable.referencedFrom].some(
      (m) => m.scope?.innerNames.has(name) && !(m === variable.module && name === variable.name),
    )

  for (const external of graph.externals.values()) {
    for (const variable of external.variables.values()) if (variable.included) assign(variable)
  }
  for (const module of ordered) {
    for (const statement of module.statements) {
      if (!statement.included) continue
      for (const name of statement.declares) assign(module.variables.get(name) ?? module.getVariable(name))
    }
    const namespace = module.variables.get('*')
    if (namespace?.included) assign(namespace)
  }
}

const renderBinding = ({ variable, member }: Binding): string =>
  !member ? variable.finalName
  : /^[A-Za-z_$][\w$]*$/.test(member) ? `${variable.finalName}.${member}`
  : `${variable.finalName}[${JSON.stringify(member)}]`

/** One module's share of a chunk: its kept statements, with final names. */
function renderModule(module: Module, chunkOf: Map<Module, Chunk>): string {
  if (!module.isIncluded) return ''
  const ms = new MagicString(module.code)
  const targetOf = (source: string) => module.resolvedIds.get(source)

  if (module.isCommonJS) {
    if (!module.statements[0]!.included) return ''
    for (const { node, source } of module.requires) {
      const dep = targetOf(source)
      if (dep instanceof Module) ms.overwrite(node.start, node.end, `${dep.getVariable('*cjs').finalName}()`)
    }
    const body = ms.toString().trim().replace(/^/gm, '  ')
    return `var ${module.getVariable('*cjs').finalName} = __commonJS((exports, module) => {\n${body}\n});`
  }

  // Removing a statement takes the rest of its line along, when that is only whitespace.
  const lineEnd = (end: number) => {
    const match = /^[ \t]*\r?\n/.exec(module.code.slice(end))
    return match ? end + match[0].length : end
  }
  const included = module.statements.filter((s) => s.included && s.kind === 'code')
  const isKept = (pos: number) => included.some((s) => s.node.start <= pos && pos < s.node.end)

  for (const node of module.ast.body) {
    const statement = module.statements.find((s) => s.node === node)
    if (statement?.kind === 'cjs-import') {
      const imported = module.variables.get(statement.declares[0]!)!
      const required = statement.bindings[0]!.variable
      if (statement.included) {
        ms.overwrite(node.start, node.end, `var ${imported.finalName} = __toESM(${required.finalName}());`)
      } else ms.remove(node.start, lineEnd(node.end))
    } else if (!statement || !statement.included) {
      ms.remove(node.start, lineEnd(node.end)) // imports, `export { a }`, `export * from`, unused code
    } else if (node.type === 'ExportNamedDeclaration') {
      ms.remove(node.start, node.declaration!.start) // `export const a` → `const a`
    } else if (node.type === 'ExportDefaultDeclaration') {
      const d = node.declaration as AnyNode
      if (d.id) {
        ms.remove(node.start, d.start) // `export default function f` → `function f`
      } else {
        ms.overwrite(node.start, d.start, `const ${module.getVariable(module.defaultName).finalName} = `)
        if (module.code[node.end - 1] !== ';') ms.appendLeft(node.end, ';')
      }
    }
  }

  // Rename references and declarations to their final names.
  for (const ref of module.scope!.moduleRefs) {
    if (!isKept(ref.node.start)) continue
    const text = renderBinding(module.bindings.get(ref.name)!)
    if (text !== ref.name) ms.overwrite(ref.node.start, ref.node.end, ref.shorthand ? `${ref.name}: ${text}` : text)
  }
  for (const decl of module.scope!.moduleDecls) {
    if (!isKept(decl.node.start)) continue
    const final = module.getVariable(decl.name).finalName
    if (final !== decl.name) ms.overwrite(decl.node.start, decl.node.end, decl.shorthand ? `${decl.name}: ${final}` : final)
  }
  // `import('./page.ts')` → `import('./page-a1b2c3d4.js')`, through a placeholder until hashes are known.
  for (const { node, source } of module.dynamicImports) {
    const target = targetOf(source)
    if (target instanceof Module) ms.overwrite(node.start, node.end, `'${chunkOf.get(target)!.placeholder}'`)
  }
  const namespace = module.variables.get('*')
  if (namespace?.included) {
    const members = module
      .getExportNames()
      .map((name) => `${/^[A-Za-z_$][\w$]*$/.test(name) ? name : JSON.stringify(name)}: ${renderBinding(module.traceExport(name, module.id))}`)
    ms.append(`\nconst ${namespace.finalName} = /*#__PURE__*/ Object.freeze({ __proto__: null, ${members.join(', ')} });`)
  }
  return ms.toString().trim()
}

export function renderModules(chunk: Chunk, chunkOf: Map<Module, Chunk>, root: string): void {
  chunk.body = chunk.modules
    .map((module) => {
      const code = renderModule(module, chunkOf)
      return code && `// ${path.posix.relative(root, module.id)}\n${code}`
    })
    .filter(Boolean)
    .join('\n\n')
}

/** The whole chunk, with placeholders where other chunks' file names go. */
export function renderChunk(chunk: Chunk): string {
  const head: string[] = []

  for (const [external, variables] of chunk.externals) {
    const named: string[] = []
    for (const v of variables) {
      if (v.name === '*') head.push(`import * as ${v.finalName} from '${external.id}';`)
      else if (v.name === 'default') head.push(`import ${v.finalName} from '${external.id}';`)
      else named.push(v.name === v.finalName ? v.name : `${v.name} as ${v.finalName}`)
    }
    if (named.length) head.push(`import { ${named.join(', ')} } from '${external.id}';`)
    if (!variables.size) head.push(`import '${external.id}';`)
  }
  for (const dependency of chunk.dependencies) {
    const names = [...(chunk.imports.get(dependency) ?? [])].map((v) => v.finalName)
    head.push(
      names.length
        ? `import { ${names.join(', ')} } from '${dependency.placeholder}';`
        : `import '${dependency.placeholder}';`,
    )
  }
  const usesCommonJS = chunk.modules.some((m) => m.isCommonJS && m.statements[0]!.included)
  const usesToESM = chunk.modules.some((m) => m.statements.some((s) => s.kind === 'cjs-import' && s.included))
  const helpers = [usesCommonJS && COMMONJS_HELPERS.__commonJS, usesToESM && COMMONJS_HELPERS.__toESM]

  const exported = new Map<string, string>() // exported name → local name
  for (const variable of chunk.exports) exported.set(variable.finalName, variable.finalName)
  const entry = chunk.entryModule
  const tail: string[] = []
  if (entry?.isCommonJS) {
    tail.push(`export default ${entry.getVariable('*cjs').finalName}();`)
  } else if (entry) {
    for (const name of entry.getExportNames()) {
      const binding = entry.traceExport(name, entry.id)
      if (binding.member) throw new Error(`Re-exporting "${name}" from a CommonJS module is not supported`)
      exported.set(name, binding.variable.finalName)
    }
  }
  if (exported.size) {
    const specifiers = [...exported].map(([name, local]) => (name === local ? name : `${local} as ${name}`))
    tail.push(`export { ${specifiers.join(', ')} };`)
  }
  return [head.join('\n'), helpers.filter(Boolean).join('\n'), chunk.body, tail.join('\n')]
    .filter(Boolean)
    .join('\n\n') + '\n'
}

/** `assets/[name]-[hash].js` → `assets/index-1a2b3c4d.js` */
export function fileNameFor(pattern: string, name: string, content: string | Uint8Array, ext = '.js'): string {
  return pattern
    .replace('[name]', name)
    .replace('[hash]', getHash(content))
    .replace('[extname]', ext)
}

/** Replace placeholders by relative paths, now that every chunk has its file name. */
export function resolvePlaceholders(code: string, chunk: Chunk, chunks: Chunk[]): string {
  return code.replace(/__CHUNK_(\d+)__/g, (_, index) => {
    const target = chunks.find((c) => c.index === Number(index))!
    const relative = path.posix.relative(path.posix.dirname(chunk.fileName), target.fileName)
    return relative.startsWith('.') ? relative : `./${relative}`
  })
}
