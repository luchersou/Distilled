// vite:resolve — from an import specifier to a file on disk.
//
//   /src/main.ts        root-relative: how the browser asks for files
//   /@fs/C:/lib/x.ts    a file outside the root
//   ./button            relative, extensions and index files tried in turn
//   react, a/b          bare: node_modules, following package.json
//                       `exports` (conditions import, module, browser,
//                       default), then `module`, then `main`
//
// Queries (`?import`, `?direct`, `?t=`) are kept on the resolved id: the same
// file can be two modules, as CSS asked for by a <link> and as CSS imported
// from JavaScript.

import fs from 'node:fs'
import path from 'node:path'
import type { ResolvedConfig } from '../config.ts'
import type { Plugin, ResolvedId } from '../plugin.ts'
import {
  CLIENT_ENTRY,
  CLIENT_PUBLIC_PATH,
  FS_PREFIX,
  bareImportRE,
  cleanUrl,
  fsPathFromUrl,
  isFile,
  normalizePath,
} from '../utils.ts'

const CONDITIONS = ['import', 'module', 'browser', 'default']

/** Pick a target from a package.json `exports` value, by the first matching condition. */
function pickExport(target: unknown): string | null {
  if (typeof target === 'string') return target
  if (Array.isArray(target)) return pickExport(target[0])
  if (target && typeof target === 'object') {
    for (const [condition, value] of Object.entries(target)) {
      if (CONDITIONS.includes(condition)) {
        const found = pickExport(value)
        if (found) return found
      }
    }
  }
  return null
}

export function resolvePlugin(config: ResolvedConfig): Plugin {
  const { root } = config
  const { alias, extensions } = config.resolve

  const tryFile = (file: string, importer?: string): string | null => {
    if (isFile(file)) return file
    for (const ext of extensions) if (isFile(file + ext)) return file + ext
    // TypeScript's convention: `import './util.js'` means util.ts.
    if (importer && /\.[cm]?tsx?$/.test(cleanUrl(importer)) && /\.js$/.test(file)) {
      for (const ext of ['.ts', '.tsx']) if (isFile(file.slice(0, -3) + ext)) return file.slice(0, -3) + ext
    }
    if (fs.statSync(file, { throwIfNoEntry: false })?.isDirectory()) {
      for (const ext of extensions) if (isFile(`${file}/index${ext}`)) return `${file}/index${ext}`
    }
    return null
  }

  const resolveBare = (specifier: string, importer: string | undefined): ResolvedId | null => {
    const parts = specifier.split('/')
    const name = specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]!
    const subpath = specifier.slice(name.length) // '' or '/client'

    // Walk up from the importer, as Node does, to the first node_modules/<name>.
    let dir = importer ? path.posix.dirname(cleanUrl(importer)) : root
    let pkgDir: string
    for (;;) {
      pkgDir = `${dir}/node_modules/${name}`
      if (isFile(`${pkgDir}/package.json`)) break
      const parent = path.posix.dirname(dir)
      if (parent === dir) return null
      dir = parent
    }
    const pkg = JSON.parse(fs.readFileSync(`${pkgDir}/package.json`, 'utf8'))

    let entry: string | null = null
    if (pkg.exports) {
      const map =
        typeof pkg.exports === 'object' && Object.keys(pkg.exports).some((k) => k.startsWith('.'))
          ? pkg.exports
          : { '.': pkg.exports }
      entry = pickExport(map[`.${subpath}`])
      if (!entry) throw new Error(`Package "${name}" does not export "${`.${subpath}`}"`)
    } else {
      entry = subpath ? `.${subpath}` : (pkg.module ?? pkg.main ?? 'index.js')
    }
    const id = tryFile(path.posix.join(pkgDir, entry!))
    if (!id) return null
    return { id, moduleSideEffects: pkg.sideEffects === false ? false : undefined }
  }

  return {
    name: 'vite:resolve',

    resolveId(source, importer) {
      for (const [find, replacement] of Object.entries(alias)) {
        if (source === find || source.startsWith(`${find}/`)) source = replacement + source.slice(find.length)
      }
      if (source === CLIENT_PUBLIC_PATH) return CLIENT_ENTRY

      const queryIndex = source.indexOf('?')
      const file = queryIndex === -1 ? source : source.slice(0, queryIndex)
      const query = queryIndex === -1 ? '' : source.slice(queryIndex)
      const withQuery = (id: string | null) => (id ? normalizePath(id) + query : null)

      if (file.startsWith(FS_PREFIX)) return withQuery(tryFile(fsPathFromUrl(file)))
      if (/^[a-zA-Z]:\//.test(file)) return withQuery(tryFile(file)) // absolute, Windows
      if (file.startsWith('/')) return withQuery(tryFile(root + file) ?? tryFile(file)) // root, then POSIX absolute
      if (file.startsWith('.')) {
        const dir = importer ? path.posix.dirname(cleanUrl(importer)) : root
        return withQuery(tryFile(path.posix.join(dir, file), importer))
      }
      if (bareImportRE.test(file)) {
        const resolved = resolveBare(file, importer)
        return resolved && { ...resolved, id: normalizePath(resolved.id) + query }
      }
      return null
    },
  }
}
