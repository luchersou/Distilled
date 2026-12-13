// Hot module replacement, the browser's half: `import.meta.hot` and what
// happens when an update arrives. Nothing here touches the DOM or the
// network: the client hands in how to import a module, so the same code runs
// in the browser and in tests.
//
// An update names a boundary (`path`) and the module to import again
// (`acceptedPath`). The client runs the old module's dispose callback, imports
// the new version with `?t=<timestamp>` (a new URL: the browser's module map
// keeps the old one forever), then calls the boundary's accept callbacks with
// the new module.

export interface Update {
  type: 'js-update' | 'css-update'
  path: string
  acceptedPath: string
  timestamp: number
}

type ModuleNamespace = Record<string, any>

interface HotCallback {
  deps: string[]
  fn: (modules: (ModuleNamespace | undefined)[]) => void
}

export class HMRClient {
  /** Owner path → the callbacks its `accept()` calls registered. */
  readonly hotModulesMap = new Map<string, HotCallback[]>()
  readonly disposeMap = new Map<string, (data: any) => void | Promise<void>>()
  readonly pruneMap = new Map<string, (data: any) => void | Promise<void>>()
  /** `import.meta.hot.data`: survives from one version of a module to the next. */
  readonly dataMap = new Map<string, any>()
  readonly importUpdatedModule: (update: Update) => Promise<ModuleNamespace>
  readonly log: (message: string) => void

  constructor(
    importUpdatedModule: (update: Update) => Promise<ModuleNamespace>,
    log: (message: string) => void = () => {},
  ) {
    this.importUpdatedModule = importUpdatedModule
    this.log = log
  }

  /**
   * Fetch every update first, then run the callbacks in order: a callback
   * never sees half an update.
   */
  async handleUpdates(updates: Update[]): Promise<void> {
    const callbacks = await Promise.all(updates.map((update) => this.fetchUpdate(update)))
    for (const run of callbacks) run?.()
  }

  async fetchUpdate(update: Update): Promise<(() => void) | undefined> {
    const { path, acceptedPath } = update
    const callbacks = this.hotModulesMap.get(path)
    if (!callbacks) return // the boundary is not on this page

    const isSelfUpdate = path === acceptedPath
    const qualified = callbacks.filter(({ deps }) => deps.includes(acceptedPath))
    let fetched: ModuleNamespace | undefined
    if (isSelfUpdate || qualified.length) {
      await this.disposeMap.get(acceptedPath)?.(this.dataMap.get(acceptedPath))
      fetched = await this.importUpdatedModule(update)
    }
    return () => {
      for (const { deps, fn } of qualified) fn(deps.map((dep) => (dep === acceptedPath ? fetched : undefined)))
      this.log(`[vite] hot updated: ${isSelfUpdate ? path : `${acceptedPath} via ${path}`}`)
    }
  }

  /** Modules no longer imported by anything: let them clean up. */
  async prune(paths: string[]): Promise<void> {
    for (const path of paths) {
      await this.pruneMap.get(path)?.(this.dataMap.get(path))
    }
  }
}

/** `import.meta.hot` for one module. */
export class HMRContext {
  private readonly client: HMRClient
  private readonly ownerPath: string

  constructor(client: HMRClient, ownerPath: string) {
    this.client = client
    this.ownerPath = ownerPath
    if (!client.dataMap.has(ownerPath)) client.dataMap.set(ownerPath, {})
    // A new version of the module is running: the old version's callbacks go.
    client.hotModulesMap.set(ownerPath, [])
  }

  get data(): any {
    return this.client.dataMap.get(this.ownerPath)
  }

  /**
   * accept()                         the module takes its own updates
   * accept(mod => ...)               same, with its new version
   * accept('./dep', dep => ...)      takes updates of one import
   * accept(['./a', './b'], ([a, b]) => ...)
   */
  accept(deps?: any, callback?: any): void {
    if (typeof deps === 'function' || !deps) {
      this.acceptDeps([this.ownerPath], ([mod]) => deps?.(mod))
    } else if (typeof deps === 'string') {
      this.acceptDeps([deps], ([mod]) => callback?.(mod))
    } else {
      this.acceptDeps(deps, callback ?? (() => {}))
    }
  }

  dispose(callback: (data: any) => void): void {
    this.client.disposeMap.set(this.ownerPath, callback)
  }

  prune(callback: (data: any) => void): void {
    this.client.pruneMap.set(this.ownerPath, callback)
  }

  private acceptDeps(deps: string[], fn: HotCallback['fn']): void {
    this.client.hotModulesMap.get(this.ownerPath)!.push({ deps, fn })
  }
}
