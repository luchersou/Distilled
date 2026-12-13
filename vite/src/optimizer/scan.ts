// The scan: which bare imports does the app make? Crawl from the module
// scripts of index.html through the app's own files, transforming each one
// with the plugins (TypeScript must be stripped before it can be parsed),
// and collect every import that resolves into node_modules. The original
// runs esbuild over the app for this; the idea is the same.

import { parse } from 'acorn'
import fs from 'node:fs'
import type { ResolvedConfig } from '../config.ts'
import { findModuleScripts } from '../plugins/html.ts'
import { createPluginContainer } from '../pluginContainer.ts'
import { type AnyNode, bareImportRE, cleanUrl, isJSRequest, walk } from '../utils.ts'

export async function scanImports(config: ResolvedConfig): Promise<Record<string, string>> {
  const container = createPluginContainer(config.plugins.filter((p) => p.name !== 'vite:import-analysis'))
  const html = `${config.root}/index.html`
  const queue: string[] = []
  if (fs.existsSync(html)) {
    for (const { url } of findModuleScripts(fs.readFileSync(html, 'utf8'))) {
      const resolved = await container.resolveId(url, html)
      if (resolved) queue.push(resolved.id)
    }
  }

  const deps: Record<string, string> = {}
  const seen = new Set<string>()
  while (queue.length) {
    const id = queue.shift()!
    if (seen.has(id)) continue
    seen.add(id)
    let code = (await container.load(id)) ?? fs.readFileSync(cleanUrl(id), 'utf8')
    code = await container.transform(code, id)

    const specifiers: string[] = []
    try {
      walk(parse(code, { ecmaVersion: 'latest', sourceType: 'module' }), (node: AnyNode) => {
        if (node.source?.type === 'Literal' && /^(?:Import|Export)/.test(node.type)) specifiers.push(node.source.value)
      })
    } catch {
      continue // not JavaScript after all: nothing to follow
    }
    for (const specifier of specifiers) {
      const resolved = await container.resolveId(specifier, id)
      if (!resolved) continue
      if (resolved.id.includes('/node_modules/')) {
        if (bareImportRE.test(specifier)) deps[specifier] = cleanUrl(resolved.id)
      } else if (resolved.id.startsWith(config.root) && isJSRequest(resolved.id)) {
        queue.push(resolved.id)
      }
    }
  }
  return deps
}
