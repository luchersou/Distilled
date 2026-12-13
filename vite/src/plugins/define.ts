// vite:define — `import.meta.env.MODE`, `process.env.NODE_ENV` and the
// `define` option, replaced by their values as text before anything parses
// the code. In the build, `if (import.meta.env.DEV)` becomes `if (false)`.
// Like the original, this is a regular expression over the source, not an AST
// transform: it does not look at strings or comments.

import type { ResolvedConfig } from '../config.ts'
import type { Plugin } from '../plugin.ts'
import { cleanUrl } from '../utils.ts'

export function definePlugin(config: ResolvedConfig): Plugin {
  const replacements: Record<string, string> = {
    'process.env.NODE_ENV': JSON.stringify(config.isProduction ? 'production' : 'development'),
    'import.meta.env': JSON.stringify(config.env),
    ...Object.fromEntries(Object.entries(config.env).map(([k, v]) => [`import.meta.env.${k}`, JSON.stringify(v)])),
    ...config.define,
  }
  // Longest first, so `import.meta.env.DEV` wins over `import.meta.env`.
  const keys = Object.keys(replacements).sort((a, b) => b.length - a.length)
  const escape = (key: string) => key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const pattern = new RegExp(`(?<![\\w$.])(?:${keys.map(escape).join('|')})(?![\\w$])`, 'g')

  return {
    name: 'vite:define',
    transform(code, id) {
      if (!/\.(?:[cm]?[jt]s|[jt]sx)$/.test(cleanUrl(id))) return
      return code.replace(pattern, (match) => replacements[match]!)
    },
  }
}
