// vite:import-analysis — the last plugin in dev, and the one that makes
// serving unbundled ES modules work. For every module the browser asks for:
//
//   1. rewrite each import to a URL the browser can fetch:
//        './button'   → '/src/button.ts'
//        'react'      → '/node_modules/.vite/deps/react.js?v=1a2b3c4d'
//        './app.css'  → '/src/app.css?import'  (JS, not CSS: see vite:css)
//        './logo.png' → '/src/logo.png?import' (JS that exports the URL)
//      and add `?t=<timestamp>` to a module changed since it was first served,
//      so the browser fetches the new version instead of its cached one
//   2. record the imports in the module graph: the graph is what turns a
//      changed file into the list of modules to update
//   3. if the module uses `import.meta.hot`, give it its own hot context, and
//      record which imports its `accept()` calls accept
//
// The original scans imports with es-module-lexer, which is faster than a
// parser; this model parses with acorn and walks the tree.

import { parse } from 'acorn'
import path from 'node:path'
import type { ResolvedConfig } from '../config.ts'
import type { Plugin } from '../plugin.ts'
import type { ViteDevServer } from '../server/index.ts'
import {
  type AnyNode,
  CLIENT_PUBLIC_PATH,
  MagicString,
  bareImportRE,
  cleanUrl,
  idToUrl,
  injectQuery,
  isDirectCSSRequest,
  isJSRequest,
  removeImportQuery,
  removeTimestampQuery,
  walk,
} from '../utils.ts'

const isImportMetaHot = (node: AnyNode) =>
  node.type === 'MemberExpression' &&
  !node.computed &&
  node.property.name === 'hot' &&
  node.object.type === 'MetaProperty'

const isLocalSpecifier = (specifier: string) => !/^(?:[a-z]+:)?\/\//i.test(specifier) && !specifier.startsWith('data:')

/**
 * A pre-bundled CommonJS dependency only has a default export (its
 * `module.exports`). Named imports become property reads:
 *   import React, { useState } from 'react'
 * → import __vite__cjsImport0 from '/node_modules/.vite/deps/react.js?v=...'
 *   const React = __vite__cjsImport0.__esModule ? __vite__cjsImport0.default : __vite__cjsImport0
 *   const useState = __vite__cjsImport0["useState"]
 */
function interopNamedImports(declaration: AnyNode, url: string, index: number): string {
  const cjs = `__vite__cjsImport${index}`
  const lines = [`import ${cjs} from ${JSON.stringify(url)}`]
  for (const s of declaration.specifiers) {
    const local = s.local.name
    if (s.type === 'ImportDefaultSpecifier') lines.push(`const ${local} = ${cjs}.__esModule ? ${cjs}.default : ${cjs}`)
    else if (s.type === 'ImportNamespaceSpecifier') lines.push(`const ${local} = ${cjs}`)
    else lines.push(`const ${local} = ${cjs}[${JSON.stringify(s.imported.name ?? s.imported.value)}]`)
  }
  return lines.join('; ')
}

export function importAnalysisPlugin(config: ResolvedConfig): Plugin {
  let server: ViteDevServer

  return {
    name: 'vite:import-analysis',

    configureServer(s) {
      server = s
    },

    async transform(code, importer) {
      if (isDirectCSSRequest(importer) || cleanUrl(importer).endsWith('.html')) return
      const importerModule = server.moduleGraph.getModuleById(importer)
      if (!importerModule) return

      let ast
      try {
        ast = parse(code, { ecmaVersion: 'latest', sourceType: 'module' })
      } catch (e) {
        return this.error(`Failed to parse source for import analysis: ${(e as Error).message}`)
      }

      const imports: { source: AnyNode; declaration?: AnyNode }[] = []
      const acceptedDeps: AnyNode[] = []
      let hasHot = false
      let isSelfAccepting = false
      walk(ast, (node) => {
        if (
          (node.type === 'ImportDeclaration' || node.type === 'ExportNamedDeclaration' || node.type === 'ExportAllDeclaration') &&
          node.source
        ) {
          imports.push({ source: node.source, declaration: node.type === 'ImportDeclaration' ? node : undefined })
        } else if (node.type === 'ImportExpression' && node.source.type === 'Literal') {
          imports.push({ source: node.source })
        } else if (isImportMetaHot(node)) {
          hasHot = true
        } else if (
          node.type === 'CallExpression' &&
          node.callee.type === 'MemberExpression' &&
          node.callee.property.name === 'accept' &&
          isImportMetaHot(node.callee.object)
        ) {
          // accept() / accept(cb): the module updates itself.
          // accept('./dep', cb) / accept(['./a', './b'], cb): it updates for those imports.
          const [first] = node.arguments
          if (!first || first.type.endsWith('FunctionExpression')) isSelfAccepting = true
          else if (first.type === 'Literal') acceptedDeps.push(first)
          else if (first.type === 'ArrayExpression') acceptedDeps.push(...first.elements.filter((e: AnyNode) => e?.type === 'Literal'))
        }
      })

      const { moduleGraph, depsOptimizer } = server
      const normalizeUrl = async (specifier: string) => {
        const resolved = await this.resolve(specifier, importer)
        if (!resolved) {
          const from = path.posix.relative(config.root, cleanUrl(importer))
          return this.error(`Failed to resolve import "${specifier}" from "${from}". Does the file exist?`)
        }
        if (depsOptimizer && bareImportRE.test(specifier) && resolved.id.includes('/node_modules/')) {
          return depsOptimizer.registerDep(specifier, cleanUrl(resolved.id))
        }
        let url = idToUrl(resolved.id, config.root)
        if (!isJSRequest(url)) url = injectQuery(url, 'import')
        const dep = await moduleGraph.ensureEntryFromUrl(url)
        if (dep.lastHMRTimestamp > 0) url = injectQuery(url, `t=${dep.lastHMRTimestamp}`)
        return { url, needsInterop: false }
      }

      const ms = new MagicString(code)
      const importedUrls = new Set<string>()
      let interopIndex = 0
      for (const { source, declaration } of imports) {
        const specifier: string = source.value
        // The client is one module for the whole page: always the same URL.
        if (!isLocalSpecifier(specifier) || specifier === CLIENT_PUBLIC_PATH) continue
        const { url, needsInterop } = await normalizeUrl(specifier)
        importedUrls.add(removeTimestampQuery(url))
        if (needsInterop && declaration?.specifiers.length) {
          ms.overwrite(declaration.start, declaration.end, interopNamedImports(declaration, url, interopIndex++))
        } else {
          ms.overwrite(source.start, source.end, JSON.stringify(url))
        }
      }

      // Accepted deps are written as the module graph's URLs: that is what
      // the server names in an update, and what the client compares against.
      const acceptedUrls = new Set<string>()
      for (const node of acceptedDeps) {
        const url = removeImportQuery(removeTimestampQuery((await normalizeUrl(node.value)).url))
        acceptedUrls.add(url)
        ms.overwrite(node.start, node.end, JSON.stringify(url))
      }

      if (hasHot) {
        ms.prepend(
          `import { createHotContext as __vite__createHotContext } from ${JSON.stringify(CLIENT_PUBLIC_PATH)};` +
            `import.meta.hot = __vite__createHotContext(${JSON.stringify(importerModule.url)});\n`,
        )
      }

      const pruned = await moduleGraph.updateModuleInfo(importerModule, importedUrls, acceptedUrls, isSelfAccepting)
      // An import that went away: if nothing else imports the module, the
      // client runs its prune callbacks (a stylesheet removes its <style>).
      if (pruned.size) server.ws.send({ type: 'prune', paths: [...pruned].map((m) => m.url) })

      return ms.toString()
    },
  }
}
