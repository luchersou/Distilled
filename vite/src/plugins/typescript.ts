// vite:typescript — TypeScript to JavaScript, one file at a time.
//
// Vite never type-checks: that is the editor's and `tsc --noEmit`'s job. It
// only removes the types, file by file, which is fast precisely because no
// file needs to know about any other. The original uses esbuild (Oxc since
// Vite 8); this model uses Node's own type stripper, which handles the same
// erasable syntax (no enums, no namespaces). It replaces types with spaces,
// so every position stays where it was: dev needs no source maps. The build
// does not care about positions, and squeezes the spaces out.

import { stripTypeScriptTypes } from 'node:module'
import type { Plugin } from '../plugin.ts'
import { cleanUrl } from '../utils.ts'

function stripTypes(code: string): string {
  // Node warns that the stripper is experimental, once per process: keep the
  // dev server's output clean.
  const emitWarning = process.emitWarning
  process.emitWarning = () => {}
  try {
    return stripTypeScriptTypes(code, { mode: 'strip' })
  } finally {
    process.emitWarning = emitWarning
  }
}

/**
 * Drop what the stripper blanked out, a space caught between two blanked
 * pieces (`a: number` → `a`), and lines it left empty.
 */
function compact(original: string, stripped: string): string {
  const before = original.split('\n')
  return stripped
    .split('\n')
    .flatMap((line, i) => {
      const source = before[i]!
      const blanked = [...line].map((ch, j) => ch !== source[j])
      let kept = ''
      for (let j = 0; j < line.length; j++) {
        if (blanked[j] && line[j] === ' ') continue
        if (line[j] === ' ' && blanked[j - 1] && blanked[j + 1]) continue
        kept += line[j]
      }
      return kept.trim() === '' && source.trim() !== '' ? [] : [kept.trimEnd()]
    })
    .join('\n')
}

export function typescriptPlugin(command: 'serve' | 'build'): Plugin {
  return {
    name: 'vite:typescript',
    transform(code, id) {
      if (!/\.[cm]?ts$/.test(cleanUrl(id))) return
      const stripped = stripTypes(code)
      return command === 'build' ? compact(code, stripped) : stripped
    },
  }
}
