// The module graph of a build: load every module reachable from the entries
// through the plugins, link imports to exports, order modules as they would
// run, then mark what the output needs (tree shaking).

import fs from 'node:fs'
import type { PluginContainer } from '../pluginContainer.ts'
import { bareImportRE, cleanUrl } from '../utils.ts'
import { ExternalModule, Module, includeVariable } from './module.ts'

export class Graph {
  readonly modules = new Map<string, Module>()
  readonly externals = new Map<string, ExternalModule>()
  private readonly loading = new Map<string, Promise<Module>>()
  private readonly container: PluginContainer
  private readonly isExternal: (source: string) => boolean

  constructor(container: PluginContainer, isExternal: (source: string) => boolean = () => false) {
    this.container = container
    this.isExternal = isExternal
  }

  /** Load the graph. The modules come back in execution order. */
  async build(entryIds: string[]): Promise<{ entries: Module[]; dynamicEntries: Module[]; ordered: Module[] }> {
    const entries = await Promise.all(entryIds.map((id) => this.fetchModule(id)))
    for (const module of this.modules.values()) module.prepareCommonJSImports()
    for (const module of this.modules.values()) module.link()
    const { ordered, dynamicEntries } = this.sortModules(entries)
    this.includeStatements(entries, dynamicEntries, ordered)
    return { entries, dynamicEntries, ordered }
  }

  private fetchModule(id: string, moduleSideEffects = true): Promise<Module> {
    const existing = this.modules.get(id)
    // An import cycle comes back to a module that is still fetching its
    // dependencies: hand it over as it is, instead of waiting on itself.
    if (existing) return Promise.resolve(existing)
    let promise = this.loading.get(id)
    if (!promise) {
      promise = this.loadModule(id, moduleSideEffects)
      this.loading.set(id, promise)
    }
    return promise
  }

  private async loadModule(id: string, moduleSideEffects: boolean): Promise<Module> {
    // load → transform: the same two hooks the dev server calls per request.
    let code = await this.container.load(id)
    if (code == null) {
      try {
        code = fs.readFileSync(cleanUrl(id), 'utf8')
      } catch {
        throw new Error(`Could not load ${id}`)
      }
    }
    code = await this.container.transform(code, id)
    let module: Module
    try {
      module = new Module(id, code, moduleSideEffects)
    } catch (error) {
      throw new Error(`Could not parse ${id} (did a plugin forget to turn it into JavaScript?): ${(error as Error).message}`)
    }
    this.modules.set(id, module)

    const sources = new Set([...module.sources, ...module.dynamicImports.map((d) => d.source)])
    await Promise.all(
      [...sources].map(async (source) => {
        module.resolvedIds.set(source, await this.resolveDependency(source, id))
      }),
    )
    return module
  }

  private async resolveDependency(source: string, importer: string): Promise<Module | ExternalModule> {
    if (this.isExternal(source)) return this.getExternal(source)
    const resolved = await this.container.resolveId(source, importer)
    if (!resolved) {
      if (!bareImportRE.test(source)) throw new Error(`Could not resolve "${source}" from "${importer}"`)
      this.container.context.warn(`"${source}" could not be resolved: treating it as external`)
      return this.getExternal(source)
    }
    if (resolved.external) return this.getExternal(resolved.id)
    return this.fetchModule(resolved.id, resolved.moduleSideEffects !== false)
  }

  private getExternal(id: string): ExternalModule {
    let external = this.externals.get(id)
    if (!external) this.externals.set(id, (external = new ExternalModule(id)))
    return external
  }

  /**
   * Execution order: a module runs after everything it imports, in the order
   * of its import statements. `import()` targets come after, as entries of
   * their own.
   */
  private sortModules(entries: Module[]): { ordered: Module[]; dynamicEntries: Module[] } {
    const ordered: Module[] = []
    const visit = (module: Module) => {
      if (module.execIndex !== -1) return
      module.execIndex = -2 // in progress: a cycle stops here
      for (const source of module.sources) {
        const dep = module.resolvedIds.get(source)
        if (dep instanceof Module) visit(dep)
      }
      module.execIndex = ordered.length
      ordered.push(module)
    }
    const dynamicEntries: Module[] = []
    entries.forEach(visit)
    for (let i = 0; i < ordered.length; i++) {
      for (const { source } of ordered[i]!.dynamicImports) {
        const target = ordered[i]!.resolvedIds.get(source)
        if (!(target instanceof Module) || entries.includes(target) || dynamicEntries.includes(target)) continue
        dynamicEntries.push(target)
        visit(target)
      }
    }
    return { ordered, dynamicEntries }
  }

  /**
   * Tree shaking, Rollup's way: start from what must happen (the entries'
   * exports, every statement with a side effect) and follow references.
   * Whatever was never reached is left out. Including a statement can make a
   * `"sideEffects": false` module needed, whose side effects then count too:
   * repeat until nothing changes.
   */
  private includeStatements(entries: Module[], dynamicEntries: Module[], ordered: Module[]): void {
    for (const entry of [...entries, ...dynamicEntries]) {
      entry.isIncluded = true
      if (entry.isCommonJS) includeVariable(entry.getVariable('*cjs'))
      else for (const name of entry.getExportNames()) includeVariable(entry.traceExport(name, entry.id).variable)
    }
    let changed = true
    while (changed) {
      changed = false
      for (const module of ordered) if (module.includeSideEffects()) changed = true
    }
  }
}
