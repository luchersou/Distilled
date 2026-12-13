import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach } from 'vitest'
import { resolveConfig } from '../src/config.ts'
import { resolvePlugin } from '../src/plugins/resolve.ts'
import { rollup } from '../src/rollup/index.ts'
import type { RollupOptions } from '../src/rollup/types.ts'
import { createServer, type ViteDevServer } from '../src/server/index.ts'
import { normalizePath } from '../src/utils.ts'

const cleanups: (() => unknown)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

/** A project in a temporary directory: `{ 'src/main.ts': '...' }`. Removed after the test. */
export function createProject(files: Record<string, string>): string {
  const root = normalizePath(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vite-model-'))))
  writeFiles(root, files)
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }))
  return root
}

export function writeFiles(root: string, files: Record<string, string>): void {
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true })
    fs.writeFileSync(path.join(root, name), content)
  }
}

/** Bundle a project with only the resolve plugin, write it to dist/, and return the output. */
export async function bundle(
  files: Record<string, string>,
  input: RollupOptions['input'] = 'main.js',
  options: Partial<RollupOptions> = {},
) {
  const root = createProject(files)
  const config = await resolveConfig({ root, configFile: false, logLevel: 'silent' }, 'build')
  const withRoot = (id: string) => `${root}/${id}`
  const build = await rollup({
    input:
      typeof input === 'string' ? withRoot(input)
      : Array.isArray(input) ? input.map(withRoot)
      : Object.fromEntries(Object.entries(input).map(([k, v]) => [k, withRoot(v)])),
    plugins: [resolvePlugin(config), ...(options.plugins ?? [])],
    external: options.external,
    output: options.output,
  })
  const output = await build.write(`${root}/dist`)
  const chunks = Object.values(output).filter((o) => o.type === 'chunk')
  return {
    root,
    output,
    chunks,
    /** The code of the chunk whose file name starts with `name`. */
    code: (name: string) => chunks.find((c) => c.fileName.startsWith(name))!.code,
    /** Run an output file in Node; what it logs to `globalThis.log` comes back too. */
    run: async (fileName: string) => {
      globalThis.log = []
      const exports = await import(pathToFileURL(`${root}/dist/${fileName}`).href)
      return { exports, log: globalThis.log }
    },
  }
}

declare global {
  var log: unknown[]
}

/** A dev server on a free port, closed after the test. */
export async function startServer(root: string, config: Record<string, unknown> = {}): Promise<ViteDevServer> {
  const server = await createServer({ root, logLevel: 'silent', server: { watch: false }, ...config })
  await server.listen(0)
  cleanups.push(() => server.close())
  return server
}

export async function get(server: ViteDevServer, url: string, headers: Record<string, string> = {}) {
  const res = await fetch(new URL(url, server.url!), { headers })
  return { status: res.status, type: res.headers.get('content-type'), headers: res.headers, text: await res.text() }
}

/** A WebSocket client on the HMR channel, collecting what the server sends. */
export async function connectHMR(server: ViteDevServer) {
  const socket = new WebSocket(server.url!.replace('http', 'ws'), 'vite-hmr')
  const messages: any[] = []
  socket.onmessage = (event) => messages.push(JSON.parse(event.data))
  await new Promise((resolve) => (socket.onopen = resolve))
  cleanups.push(() => socket.close())
  return {
    messages,
    /** The next message of a type. Call it before causing the message. */
    async next(type: string) {
      const start = messages.length
      for (const deadline = Date.now() + 2000; Date.now() < deadline; ) {
        const found = messages.slice(start).find((m) => m.type === type)
        if (found) return found
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      throw new Error(`no "${type}" message, got ${JSON.stringify(messages.slice(start))}`)
    },
  }
}
