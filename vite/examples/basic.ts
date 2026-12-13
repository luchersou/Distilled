// A tour of the model on a small app (examples/app): what the dev server
// sends the browser, the module graph it learns, the HMR messages an edit
// produces, and what the build writes.
//
//   node examples/basic.ts           the tour
//   node examples/basic.ts --serve   then keep the server running: open it in
//                                    a browser and edit examples/app/src/counter.ts

import { fileURLToPath } from 'node:url'
import { build, createServer } from '../src/index.ts'
import type { OutputChunk } from '../src/rollup/types.ts'
import { normalizePath } from '../src/utils.ts'

const root = normalizePath(fileURLToPath(new URL('./app', import.meta.url)))
const serve = process.argv.includes('--serve')
const title = (text: string) => console.log(`\n\x1b[1m── ${text} ${'─'.repeat(Math.max(0, 70 - text.length))}\x1b[0m\n`)
const indent = (text: string) => text.trimEnd().replace(/^/gm, '  ')

// ─── Dev ──────────────────────────────────────────────────────────────────────

const server = await createServer({ root, logLevel: 'silent', server: { watch: serve } })
await server.listen(serve ? 5173 : 0)
const get = async (url: string) => (await fetch(new URL(url, server.url!))).text()

title('GET / : the page, with the HMR client added')
console.log(indent(await get('/')))

title('GET /src/main.ts : types stripped, imports rewritten, a hot context added')
console.log(indent(await get('/src/main.ts')))

title('GET /src/app.css?import : a stylesheet imported from JS is a JS module')
console.log(indent(await get('/src/app.css?import')))

// The browser would now fetch every import; do the same, so the graph is complete.
for (const url of ['/src/counter.ts', '/src/format.ts', '/src/config.json?import', '/src/logo.svg?import', '/src/base.css']) await get(url)

title('The module graph, learned one request at a time')
const main = server.moduleGraph.getModuleByUrl('/src/main.ts')!
console.log(`  /src/main.ts imports:`)
for (const dep of main.importedModules) {
  const accepted = main.acceptedHmrDeps.has(dep) ? '   ← main.ts accepts its updates' : ''
  const self = dep.isSelfAccepting ? '   ← accepts its own updates' : ''
  console.log(`    ${dep.url}${accepted}${self}`)
}

title('Editing files: what the server tells the browser')
const socket = new WebSocket(server.url!.replace('http', 'ws'), 'vite-hmr')
const messages: string[] = []
socket.onmessage = (event) => messages.push(event.data)
await new Promise((resolve) => (socket.onopen = resolve))
const edit = async (file: string, why: string) => {
  messages.length = 0
  server.watcher.emit('change', `${root}/${file}`)
  await new Promise((resolve) => setTimeout(resolve, 100))
  console.log(`  ${file}: ${why}`)
  for (const message of messages.filter((m) => !m.includes('"connected"'))) console.log(`    ${message.replace(/\d{13}/g, '<timestamp>')}`)
}
await edit('src/counter.ts', 'main.ts accepts it → counter.ts is imported again, main.ts\'s callback runs')
await edit('src/app.css', 'CSS accepts itself → its <style> tag gets the new text')
await edit('src/base.css', 'a <link> stylesheet → the tag points at the new version')
await edit('src/format.ts', 'nobody accepts it, and main.ts has no importer → reload')
socket.close()

if (serve) {
  console.log(`\n  Serving ${server.url} — edit examples/app/src/counter.ts and watch the page. Ctrl+C to stop.`)
} else {
  await server.close()

  // ─── Build ──────────────────────────────────────────────────────────────────

  title('vite build : the same plugins, run by the bundler from index.html')
  const output = await build({ root, logLevel: 'silent' })
  for (const file of Object.values(output)) console.log(`  dist/${file.fileName}`)

  const entry = Object.values(output).find((o): o is OutputChunk => o.type === 'chunk' && o.isEntry)!
  title(`dist/${entry.fileName} : one scope, tree-shaken (no formatDuration, no "unused" key)`)
  console.log(indent(entry.code))

  title('dist/index.html : pointing at the hashed files')
  console.log(indent(String((output['index.html'] as { source: string }).source)))
}
