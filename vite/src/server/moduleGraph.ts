// The dev server's module graph: which module imports which, as the browser
// has seen them. A build knows the whole graph before it writes anything; the
// dev server learns it one request at a time, from import analysis. It is
// what HMR walks: up from a changed file, through importers, to the modules
// that can accept the change.
//
// One module, three keys:
//   url   what the browser asked for, minus `?import` and `?t=`: /src/app.ts
//   id    what the plugins resolved it to: C:/proj/src/app.ts
//   file  the id without its query: what the file watcher reports

import type { ResolvedId } from '../plugin.ts'
import { cleanUrl, isDirectCSSRequest, removeImportQuery, removeTimestampQuery } from '../utils.ts'

export class ModuleNode {
  readonly url: string
  id: string | null = null
  file: string | null = null
  readonly type: 'js' | 'css'
  readonly importers = new Set<ModuleNode>()
  readonly importedModules = new Set<ModuleNode>()
  /** Imports this module's `import.meta.hot.accept(deps, cb)` takes updates for. */
  readonly acceptedHmrDeps = new Set<ModuleNode>()
  /** `undefined` until import analysis has seen the module. */
  isSelfAccepting: boolean | undefined = undefined
  /** The transformed code, kept until the file (or one it depends on) changes. */
  transformResult: { code: string; etag: string } | null = null
  /** When this module last changed through HMR: imports of it get `?t=` this. */
  lastHMRTimestamp = 0

  constructor(url: string) {
    this.url = url
    // A stylesheet from a <link> is updated by swapping the link, not by re-importing JS.
    this.type = isDirectCSSRequest(url) ? 'css' : 'js'
  }
}

export class ModuleGraph {
  readonly urlToModuleMap = new Map<string, ModuleNode>()
  readonly idToModuleMap = new Map<string, ModuleNode>()
  readonly fileToModulesMap = new Map<string, Set<ModuleNode>>()
  private readonly resolveId: (url: string) => Promise<ResolvedId | null>

  constructor(resolveId: (url: string) => Promise<ResolvedId | null>) {
    this.resolveId = resolveId
  }

  getModuleByUrl(rawUrl: string): ModuleNode | undefined {
    return this.urlToModuleMap.get(normalizeUrl(rawUrl))
  }
  getModuleById(id: string): ModuleNode | undefined {
    return this.idToModuleMap.get(removeTimestampQuery(id))
  }
  getModulesByFile(file: string): Set<ModuleNode> | undefined {
    return this.fileToModulesMap.get(file)
  }

  /** The module for a URL, created (and its id resolved) the first time. */
  async ensureEntryFromUrl(rawUrl: string): Promise<ModuleNode> {
    const url = normalizeUrl(rawUrl)
    let mod = this.urlToModuleMap.get(url)
    if (mod) return mod
    const id = (await this.resolveId(url))?.id ?? url
    // Two URLs can name the same file (`/src/a.ts`, `/@fs/C:/proj/src/a.ts`): one module.
    mod = this.idToModuleMap.get(id)
    if (!mod) {
      mod = new ModuleNode(url)
      mod.id = id
      mod.file = cleanUrl(id)
      this.idToModuleMap.set(id, mod)
      const fileModules = this.fileToModulesMap.get(mod.file) ?? new Set()
      this.fileToModulesMap.set(mod.file, fileModules.add(mod))
    }
    this.urlToModuleMap.set(url, mod)
    return mod
  }

  /**
   * Record what import analysis found. Returns the modules that lost their
   * last importer: nothing on the page uses them anymore.
   */
  async updateModuleInfo(
    mod: ModuleNode,
    importedUrls: Set<string>,
    acceptedUrls: Set<string>,
    isSelfAccepting: boolean,
  ): Promise<Set<ModuleNode>> {
    mod.isSelfAccepting = isSelfAccepting
    const previous = new Set(mod.importedModules)
    mod.importedModules.clear()
    for (const url of importedUrls) {
      const dep = await this.ensureEntryFromUrl(url)
      dep.importers.add(mod)
      mod.importedModules.add(dep)
    }
    const noLongerImported = new Set<ModuleNode>()
    for (const dep of previous) {
      if (mod.importedModules.has(dep)) continue
      dep.importers.delete(mod)
      if (!dep.importers.size) noLongerImported.add(dep)
    }
    mod.acceptedHmrDeps.clear()
    for (const url of acceptedUrls) mod.acceptedHmrDeps.add(await this.ensureEntryFromUrl(url))
    return noLongerImported
  }

  /**
   * Forget a module's transformed code, and its importers' up to the ones
   * that accept it: their code has the old `?t=` in their import URLs.
   */
  invalidateModule(mod: ModuleNode, seen = new Set<ModuleNode>(), timestamp = Date.now(), isHmr = false): void {
    if (seen.has(mod)) return
    seen.add(mod)
    if (isHmr) mod.lastHMRTimestamp = timestamp
    mod.transformResult = null
    for (const importer of mod.importers) {
      if (!importer.acceptedHmrDeps.has(mod)) this.invalidateModule(importer, seen, timestamp, isHmr)
    }
  }
}

function normalizeUrl(url: string): string {
  return removeImportQuery(removeTimestampQuery(url))
}
