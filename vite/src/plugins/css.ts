// vite:css — CSS imported from JavaScript.
//
// In dev, a stylesheet becomes a JS module that puts a <style> tag in the
// page, accepts its own hot updates (so an edit swaps the tag's text, without
// a reload), and removes the tag when no module imports it anymore. A
// stylesheet asked for by a <link> tag (`?direct`) stays plain CSS.
//
// In the build, each stylesheet becomes an empty module, and its text goes
// into one CSS file, in the order the modules run. (Vite splits CSS per
// chunk by default; one file is its `cssCodeSplit: false`.)

import type { ResolvedConfig } from '../config.ts'
import type { Plugin } from '../plugin.ts'
import { CLIENT_PUBLIC_PATH, cleanUrl, isCSSRequest, isDirectCSSRequest } from '../utils.ts'

export function cssPlugin(config: ResolvedConfig): Plugin {
  const styles = new Map<string, string>()

  return {
    name: 'vite:css',

    transform(css, id) {
      if (!isCSSRequest(id)) return
      if (config.command === 'build') {
        styles.set(cleanUrl(id), css)
        return ''
      }
      if (isDirectCSSRequest(id)) return css
      const key = JSON.stringify(cleanUrl(id))
      return [
        `import { updateStyle as __vite__updateStyle, removeStyle as __vite__removeStyle } from ${JSON.stringify(CLIENT_PUBLIC_PATH)}`,
        `const __vite__css = ${JSON.stringify(css)}`,
        `__vite__updateStyle(${key}, __vite__css)`,
        `import.meta.hot.accept()`,
        `import.meta.hot.prune(() => __vite__removeStyle(${key}))`,
        `export default __vite__css`,
      ].join('\n')
    },

    generateBundle(bundle) {
      if (config.command !== 'build') return
      let css = ''
      for (const output of Object.values(bundle)) {
        if (output.type !== 'chunk') continue
        for (const id of output.moduleIds) if (styles.has(id)) css += styles.get(id)!.trim() + '\n'
      }
      if (css) this.emitFile({ name: 'index.css', source: css })
    },
  }
}
