// vite:json — `import data from './data.json'`, and named imports of its
// top-level keys, which tree shaking can then drop one by one.

import type { Plugin } from '../plugin.ts'
import { cleanUrl } from '../utils.ts'

const RESERVED = new Set(
  'break case catch class const continue debugger default delete do else enum export extends false finally for function if import in instanceof new null return super switch this throw true try typeof var void while with yield let static implements interface package private protected public await'.split(' '),
)
const isIdentifier = (key: string) => /^[A-Za-z_$][\w$]*$/.test(key) && !RESERVED.has(key)

export function jsonPlugin(): Plugin {
  return {
    name: 'vite:json',
    transform(code, id) {
      if (!/\.json$/.test(cleanUrl(id))) return
      const data = JSON.parse(code)
      if (!data || typeof data !== 'object' || Array.isArray(data)) return `export default ${JSON.stringify(data)};`
      const lines: string[] = []
      const members: string[] = []
      for (const [key, value] of Object.entries(data)) {
        if (isIdentifier(key)) {
          lines.push(`export const ${key} = ${JSON.stringify(value)};`)
          members.push(key)
        } else members.push(`${JSON.stringify(key)}: ${JSON.stringify(value)}`)
      }
      lines.push(`export default { ${members.join(', ')} };`)
      return lines.join('\n')
    },
  }
}
