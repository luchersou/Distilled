// vite:asset — importing an image or a font gives its URL. In dev, the file's
// own URL, served as is. In the build, the file is copied to the output under
// a hashed name, so it can be cached forever, and the import gives that name.

import fs from 'node:fs'
import path from 'node:path'
import type { ResolvedConfig } from '../config.ts'
import type { Plugin } from '../plugin.ts'
import { cleanUrl, idToUrl } from '../utils.ts'

export const assetRE = /\.(?:png|jpe?g|gif|svg|webp|avif|ico|woff2?|ttf|otf|mp3|mp4|webm|wav|txt|pdf)$/

export function assetPlugin(config: ResolvedConfig): Plugin {
  return {
    name: 'vite:asset',
    load(id) {
      const file = cleanUrl(id)
      if (!assetRE.test(file)) return
      if (config.command === 'serve') return `export default ${JSON.stringify(idToUrl(file, config.root))};`
      const fileName = this.emitFile({ name: path.basename(file), source: fs.readFileSync(file) })
      return `export default ${JSON.stringify(config.base + fileName)};`
    },
  }
}
