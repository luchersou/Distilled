// Dependency pre-bundling. Unbundled dev works for your code, not for
// node_modules, for two reasons:
//
//   CommonJS   the browser only runs ES modules, and React is CommonJS
//   requests   lodash-es is 600 files: 600 requests on every page load
//
// So before serving, Vite finds the bare imports your code makes (a scan
// from index.html), and bundles each dependency into one ES module in
// node_modules/.vite/deps, with what they share split into common chunks.
// The browser gets them with `?v=<hash>` and caches them forever. The result
// is kept between runs until the lockfile or the config changes.
//
// A bare import the scan missed is found when a module importing it is
// served: the deps are bundled again, and the page reloads.

import fs from 'node:fs'
import path from 'node:path'
import type { ResolvedConfig } from '../config.ts'
import { definePlugin } from '../plugins/define.ts'
import { jsonPlugin } from '../plugins/json.ts'
import { resolvePlugin } from '../plugins/resolve.ts'
import { Module } from '../rollup/module.ts'
import { rollup } from '../rollup/index.ts'
import type { ViteDevServer } from '../server/index.ts'
import { getHash, idToUrl } from '../utils.ts'
import { scanImports } from './scan.ts'

export interface OptimizedDep {
  /** The package's entry file. */
  src: string
  /** The pre-bundled file in node_modules/.vite/deps. */
  file: string
  /** CommonJS: only a default export, named imports need rewriting (see import analysis). */
  needsInterop: boolean
}

export interface DepOptimizationMetadata {
  /** From the lockfile and the config: when it changes, the cache is stale. */
  hash: string
  /** In every dep URL (`?v=`): changes whenever the deps are bundled again. */
  browserHash: string
  optimized: Record<string, OptimizedDep>
}

export interface DepsOptimizer {
  metadata: DepOptimizationMetadata
  init(): Promise<void>
  /** The URL of a bare import, bundling it first if it is new. */
  registerDep(specifier: string, entry: string): Promise<{ url: string; needsInterop: boolean }>
}

/** `react-dom/client` → `react-dom_client`: one flat file name per dep. */
const flattenId = (id: string) => id.replace(/[/:]/g, '_')

export function createDepsOptimizer(config: ResolvedConfig, server: ViteDevServer): DepsOptimizer {
  const depsDir = `${config.cacheDir}/deps`
  const metadataFile = `${depsDir}/_metadata.json`
  const lockfile = ['package-lock.json', 'yarn.lock', 'pnpm-lock.yaml']
    .map((name) => path.join(config.root, name))
    .find((file) => fs.existsSync(file))
  const hash = getHash(
    (lockfile ? fs.readFileSync(lockfile, 'utf8') : '') + JSON.stringify([config.mode, config.optimizeDeps.include]),
  )

  const cached: DepOptimizationMetadata | null = fs.existsSync(metadataFile)
    ? JSON.parse(fs.readFileSync(metadataFile, 'utf8'))
    : null
  let metadata: DepOptimizationMetadata =
    cached?.hash === hash ? cached : { hash, browserHash: hash, optimized: {} }

  // One bundling at a time: a dep discovered during one waits for it.
  let queue = Promise.resolve()

  async function bundle(deps: Record<string, string>): Promise<void> {
    const started = Date.now()
    const build = await rollup({
      input: Object.fromEntries(Object.entries(deps).map(([specifier, src]) => [flattenId(specifier), src])),
      plugins: [resolvePlugin(config), jsonPlugin(), definePlugin(config)],
      output: { entryFileNames: '[name].js', chunkFileNames: 'chunk-[hash].js' },
    })
    fs.rmSync(depsDir, { recursive: true, force: true })
    await build.write(depsDir)

    const optimized: Record<string, OptimizedDep> = {}
    for (const [specifier, src] of Object.entries(deps)) {
      const needsInterop = new Module(src, fs.readFileSync(src, 'utf8')).isCommonJS
      optimized[specifier] = { src, file: `${depsDir}/${flattenId(specifier)}.js`, needsInterop }
    }
    metadata = { hash, browserHash: getHash(hash + JSON.stringify(deps) + Date.now()), optimized }
    fs.writeFileSync(metadataFile, JSON.stringify(metadata, null, 2))
    config.logger.info(`[vite] pre-bundled ${Object.keys(deps).join(', ')} in ${Date.now() - started}ms`)
  }

  const srcs = () => Object.fromEntries(Object.entries(metadata.optimized).map(([k, v]) => [k, v.src]))
  const urlOf = (dep: OptimizedDep) => `${idToUrl(dep.file, config.root)}?v=${metadata.browserHash}`

  return {
    get metadata() {
      return metadata
    },

    async init() {
      const discovered = await scanImports(config)
      for (const specifier of config.optimizeDeps.include) {
        const resolved = await server.pluginContainer.resolveId(specifier)
        if (resolved) discovered[specifier] = resolved.id
      }
      const known = Object.keys(metadata.optimized)
      const isCached = Object.keys(discovered).every((d) => known.includes(d)) && fs.existsSync(depsDir)
      if (isCached) {
        if (known.length) config.logger.info(`[vite] using pre-bundled deps from cache`)
        return
      }
      if (Object.keys(discovered).length) await bundle({ ...srcs(), ...discovered })
    },

    async registerDep(specifier, entry) {
      if (!metadata.optimized[specifier]) {
        queue = queue.then(async () => {
          if (metadata.optimized[specifier]) return
          config.logger.info(`[vite] new dependency found: ${specifier}, bundling deps again`)
          await bundle({ ...srcs(), [specifier]: entry })
          // Modules already on the page hold the old URLs: start over.
          server.ws.send({ type: 'full-reload' })
        })
        await queue
      }
      const dep = metadata.optimized[specifier]!
      return { url: urlOf(dep), needsInterop: dep.needsInterop }
    },
  }
}
