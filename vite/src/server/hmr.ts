// Hot module replacement, the server's half: a file changed, which modules
// in the browser must run again?
//
// From each module of the changed file, walk up through importers until a
// module that accepts the change: an HMR boundary. A boundary either accepts
// itself (`import.meta.hot.accept()`: it is imported again, with its new
// code) or accepts this import (`import.meta.hot.accept('./dep', cb)`: the
// dependency is imported again and handed to the callback). Every path up
// must end at a boundary. One that reaches a module nobody imports, such as
// the entry, means no one can take the update: reload the page.
//
//   counter.ts (changed) ─► app.ts ─► main.ts (accepts './app.ts')  boundary: main.ts
//   util.ts (changed)    ─► main.ts ─► (no importers)               dead end: full reload

import fs from 'node:fs'
import path from 'node:path'
import type { HmrContext } from '../plugin.ts'
import type { ViteDevServer } from './index.ts'
import type { ModuleNode } from './moduleGraph.ts'
import type { Update } from './ws.ts'

interface Boundary {
  boundary: ModuleNode
  acceptedVia: ModuleNode
}

/** Returns true on a dead end: some path up reaches no boundary. */
export function propagateUpdate(
  node: ModuleNode,
  boundaries: Boundary[],
  chain: ModuleNode[] = [node],
): boolean {
  if (node.isSelfAccepting) {
    boundaries.push({ boundary: node, acceptedVia: node })
    return false
  }
  // Requested by the browser but never analyzed (it failed, or is not JS): nothing to update.
  if (node.isSelfAccepting === undefined) return false
  if (!node.importers.size) return true

  for (const importer of node.importers) {
    if (importer.acceptedHmrDeps.has(node)) {
      boundaries.push({ boundary: importer, acceptedVia: node })
      continue
    }
    // An import cycle with no boundary on it: re-running it would never settle.
    if (chain.includes(importer)) return true
    if (propagateUpdate(importer, boundaries, [...chain, importer])) return true
  }
  return false
}

/** Turn changed modules into one message: an update with boundaries, or a full reload. */
export function updateModules(file: string, modules: ModuleNode[], timestamp: number, server: ViteDevServer): void {
  const updates: Update[] = []
  const invalidated = new Set<ModuleNode>()
  let needFullReload = false

  for (const mod of modules) {
    server.moduleGraph.invalidateModule(mod, invalidated, timestamp, true)
    if (needFullReload) continue
    const boundaries: Boundary[] = []
    if (propagateUpdate(mod, boundaries)) {
      needFullReload = true
      continue
    }
    for (const { boundary, acceptedVia } of boundaries) {
      updates.push({ type: `${boundary.type}-update`, path: boundary.url, acceptedPath: acceptedVia.url, timestamp })
    }
  }

  const name = path.posix.relative(server.config.root, file)
  if (needFullReload) {
    server.config.logger.info(`[vite] page reload ${name}`)
    server.ws.send({ type: 'full-reload' })
  } else if (updates.length) {
    server.config.logger.info(`[vite] hmr update ${[...new Set(updates.map((u) => u.path))].join(', ')}`)
    server.ws.send({ type: 'update', updates })
  }
}

/** What the file watcher calls. */
export async function handleHMRUpdate(file: string, server: ViteDevServer): Promise<void> {
  const timestamp = Date.now()
  if (file.endsWith('.html') && path.posix.dirname(file).startsWith(server.config.root)) {
    server.config.logger.info(`[vite] page reload ${path.posix.relative(server.config.root, file)}`)
    server.ws.send({ type: 'full-reload', path: '/' + path.posix.relative(server.config.root, file) })
    return
  }
  const mods = server.moduleGraph.getModulesByFile(file)
  if (!mods || !fs.existsSync(file)) return // not on the page, or deleted

  // Plugins may narrow the modules down, or take the update over entirely.
  const ctx: HmrContext = { file, timestamp, modules: [...mods], server }
  for (const plugin of server.config.plugins) {
    const filtered = await plugin.handleHotUpdate?.(ctx)
    if (filtered) ctx.modules = filtered
  }
  updateModules(file, ctx.modules, timestamp, server)
}
