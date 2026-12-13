// index.html is the entry point, in both commands.
//
// In dev, the server sends it almost as written: one script tag is added,
// the HMR client, and the browser fetches the page's module scripts itself.
//
// In the build, the HTML file is the bundler's input. This plugin turns it
// into a JS module that imports its scripts and stylesheets, so the bundler
// follows them like any import. When the bundle is ready, it writes the HTML
// back with those tags pointing at the hashed output files.

import path from 'node:path'
import type { ResolvedConfig } from '../config.ts'
import type { Plugin } from '../plugin.ts'
import { CLIENT_PUBLIC_PATH } from '../utils.ts'

interface Tag {
  /** The tag's text, to remove it. */
  text: string
  url: string
}

const attr = (attrs: string, name: string) =>
  new RegExp(`\\b${name}\\s*=\\s*["']([^"']*)["']`, 'i').exec(attrs)?.[1]
const isLocal = (url: string) => !/^(?:[a-z]+:)?\/\//i.test(url) && !url.startsWith('data:')

/** `<script type="module" src="...">` tags. */
export function findModuleScripts(html: string): Tag[] {
  return [...html.matchAll(/<script\b([^>]*)>\s*<\/script>/gi)]
    .filter((m) => attr(m[1]!, 'type') === 'module' && attr(m[1]!, 'src') && isLocal(attr(m[1]!, 'src')!))
    .map((m) => ({ text: m[0], url: attr(m[1]!, 'src')! }))
}

/** `<link rel="stylesheet" href="...">` tags. */
function findStylesheets(html: string): Tag[] {
  return [...html.matchAll(/<link\b([^>]*)>/gi)]
    .filter((m) => attr(m[1]!, 'rel') === 'stylesheet' && attr(m[1]!, 'href') && isLocal(attr(m[1]!, 'href')!))
    .map((m) => ({ text: m[0], url: attr(m[1]!, 'href')! }))
}

function injectIntoHead(html: string, tags: string): string {
  return /<\/head>/i.test(html) ? html.replace(/<\/head>/i, `  ${tags}\n  </head>`) : tags + '\n' + html
}

export function htmlPlugin(config: ResolvedConfig): Plugin {
  if (config.command === 'serve') {
    return {
      name: 'vite:html',
      transformIndexHtml(html) {
        const client = `<script type="module" src="${CLIENT_PUBLIC_PATH}"></script>`
        return /<head>/i.test(html) ? html.replace(/<head>/i, `<head>\n    ${client}`) : client + html
      },
    }
  }

  const pages = new Map<string, string>() // id → the HTML as written
  return {
    name: 'vite:build-html',

    transform(html, id) {
      if (!id.endsWith('.html')) return
      pages.set(id, html)
      // In the order they appear: that is the order the CSS cascades in.
      const tags = [...findModuleScripts(html), ...findStylesheets(html)].sort(
        (a, b) => html.indexOf(a.text) - html.indexOf(b.text),
      )
      return tags.map((tag) => `import ${JSON.stringify(tag.url)};`).join('\n')
    },

    generateBundle(bundle) {
      const outputs = Object.values(bundle)
      const stylesheets = outputs.filter((o) => o.fileName.endsWith('.css'))
      for (const [id, written] of pages) {
        const chunk = outputs.find((o) => o.type === 'chunk' && o.facadeModuleId === id)
        let html = written
        for (const tag of [...findModuleScripts(html), ...findStylesheets(html)]) {
          html = html.replace(new RegExp(`[ \\t]*${tag.text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\r?\\n?`), '')
        }
        const tags = [
          chunk && `<script type="module" crossorigin src="${config.base}${chunk.fileName}"></script>`,
          ...stylesheets.map((css) => `<link rel="stylesheet" crossorigin href="${config.base}${css.fileName}">`),
        ].filter(Boolean)
        const fileName = path.posix.relative(config.root, id)
        bundle[fileName] = { type: 'asset', fileName, source: injectIntoHead(html, tags.join('\n    ')) }
      }
    },
  }
}
