/**
 * Watch mode: which tests does a change affect?
 *
 * Every worker reports the imports it saw as edges (module, importer). The
 * graph keeps them reversed: for each module, who imports it. When a file
 * changes, walking importers upwards from it reaches every test file that
 * depends on it, directly or through other modules, and only those run
 * again. A test file that changes simply runs again. This is how Vitest uses
 * Vite's module graph (`getTestDependencies`, `handleFileChanged`).
 */
import { watch, type FSWatcher } from 'node:fs'
import { resolve } from 'node:path'

const key = (path: string) => (process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path))

export class ModuleGraph {
  /** Keyed by normalized path (on Windows, case does not matter). */
  private importers = new Map<string, Set<string>>()
  private paths = new Map<string, string>()

  record(edges: [module: string, importer: string][]): void {
    for (const [module, importer] of edges) {
      this.paths.set(key(module), module)
      this.paths.set(key(importer), importer)
      const set = this.importers.get(key(module)) ?? new Set()
      set.add(key(importer))
      this.importers.set(key(module), set)
    }
  }

  getImporters(module: string): string[] {
    return [...(this.importers.get(key(module)) ?? [])].map((k) => this.paths.get(k)!)
  }

  /** The test files that import `changed`, however indirectly. */
  getAffectedTests(changed: string, testFiles: string[]): string[] {
    const tests = new Map(testFiles.map((file) => [key(file), file]))
    const seen = new Set<string>()
    const affected: string[] = []
    const queue = [key(changed)]
    while (queue.length > 0) {
      const current = queue.shift()!
      if (seen.has(current)) continue
      seen.add(current)
      const test = tests.get(current)
      if (test) affected.push(test)
      queue.push(...(this.importers.get(current) ?? []))
    }
    return affected
  }
}

const ignored = /(^|[\\/])(node_modules|\.git|__snapshots__)([\\/]|$)/

/** Calls `onChange` with the files changed in `root`, gathered over 100 ms (editors save in bursts). */
export function watchFiles(root: string, onChange: (paths: string[]) => void): () => void {
  let pending = new Set<string>()
  let timer: ReturnType<typeof setTimeout> | undefined
  const watcher: FSWatcher = watch(root, { recursive: true }, (_, filename) => {
    if (!filename || ignored.test(filename)) return
    pending.add(resolve(root, filename))
    clearTimeout(timer)
    timer = setTimeout(() => {
      const paths = [...pending]
      pending = new Set()
      onChange(paths)
    }, 100)
  })
  return () => {
    clearTimeout(timer)
    watcher.close()
  }
}
