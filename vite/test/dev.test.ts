import fs from 'node:fs'
import { pathToFileURL } from 'node:url'
import { describe, expect, test } from 'vitest'
import { resolveConfig } from '../src/config.ts'
import type { Plugin } from '../src/plugin.ts'
import { connectHMR, createProject, get, startServer, writeFiles } from './helpers.ts'

const app = {
  'index.html': `<html><head><link rel="stylesheet" href="/src/base.css"></head><body><script type="module" src="/src/main.ts"></script></body></html>`,
  'src/main.ts': [
    `import { greet } from './greet'`,
    `import { helper } from './helper.js'`,
    `import data from './data.json'`,
    `import logo from './logo.svg'`,
    `import './style.css'`,
    `const message: string = greet(data.name)`,
    `export { message, helper, logo }`,
  ].join('\n'),
  'src/greet.ts': `export const greet = (name: string): string => 'hello ' + name`,
  'src/helper.ts': `export function helper<T>(value: T): T { return value }`,
  'src/data.json': `{ "name": "vite" }`,
  'src/logo.svg': `<svg xmlns="http://www.w3.org/2000/svg"></svg>`,
  'src/style.css': `h1 { color: red }`,
  'src/base.css': `body { margin: 0 }`,
}

describe('serving modules', () => {
  test('index.html gets the HMR client', async () => {
    const server = await startServer(createProject(app))
    const { type, text } = await get(server, '/')
    expect(type).toBe('text/html')
    expect(text).toContain('<head>\n    <script type="module" src="/@vite/client"></script>')
    expect(text).toContain('<script type="module" src="/src/main.ts"></script>') // the browser fetches it
  })

  test('a TS module: types stripped, every import rewritten to a URL the browser can fetch', async () => {
    const server = await startServer(createProject(app))
    const { type, text } = await get(server, '/src/main.ts')
    expect(type).toBe('text/javascript')
    expect(text).toContain(`import { greet } from "/src/greet.ts"`) // extension found
    expect(text).toContain(`import { helper } from "/src/helper.ts"`) // .js meant .ts
    expect(text).toContain(`import data from "/src/data.json?import"`)
    expect(text).toContain(`import logo from "/src/logo.svg?import"`)
    expect(text).toContain(`import "/src/style.css?import"`)
    expect(text).toMatch(/const message {9}= greet\(data\.name\)/) // positions kept: no source map needed
  })

  test('what `?import` gets: JSON, an asset URL, CSS as a module that injects a <style>', async () => {
    const server = await startServer(createProject(app))
    expect((await get(server, '/src/data.json?import')).text).toBe(
      'export const name = "vite";\nexport default { name };',
    )
    expect((await get(server, '/src/logo.svg?import')).text).toBe('export default "/src/logo.svg";')
    const css = await get(server, '/src/style.css?import')
    expect(css.type).toBe('text/javascript')
    expect(css.text).toContain('__vite__updateStyle(')
    expect(css.text).toContain('import.meta.hot = __vite__createHotContext("/src/style.css")')
  })

  test('without `?import`, files are served as they are', async () => {
    const server = await startServer(createProject(app))
    const link = await get(server, '/src/base.css')
    expect(link).toMatchObject({ type: 'text/css', text: 'body { margin: 0 }' })
    const image = await get(server, '/src/logo.svg')
    expect(image).toMatchObject({ type: 'image/svg+xml', text: app['src/logo.svg'] })
  })

  test('files outside the root are served through /@fs/', async () => {
    const shared = createProject({ 'util.ts': 'export const shared: number = 1' })
    const root = createProject({ 'main.ts': `import { shared } from '${shared}/util.ts'` })
    const server = await startServer(root)
    const { text } = await get(server, '/main.ts')
    const url = `/@fs/${shared.replace(/^\//, '')}/util.ts`
    expect(text).toContain(`from "${url}"`)
    expect((await get(server, url)).text).toContain('export const shared         = 1')
  })

  test('the client is served from /@vite/client, its own imports through /@fs/', async () => {
    const server = await startServer(createProject(app))
    const { text } = await get(server, '/@vite/client')
    expect(text).toMatch(/import \{ HMRClient, HMRContext,\s+\} from "\/@fs\/.*\/src\/client\/hmr\.ts"/)
    expect(text).toContain('export function createHotContext')
  })

  test('transformed once, then cached: an unchanged module answers 304', async () => {
    const server = await startServer(createProject(app))
    const transforms: string[] = []
    ;(server.config.plugins as Plugin[]).push({ name: 'spy', transform: (_, id) => void transforms.push(id) })
    const first = await get(server, '/src/greet.ts')
    const etag = first.headers.get('etag')!
    expect(first.headers.get('cache-control')).toBe('no-cache')
    expect((await get(server, '/src/greet.ts', { 'if-none-match': etag })).status).toBe(304)
    expect((await get(server, '/src/greet.ts')).text).toBe(first.text)
    expect(transforms).toHaveLength(1)
  })

  test('import.meta.env and define', async () => {
    const root = createProject({
      '.env': 'VITE_API=https://api.example.com\nSECRET=not-exposed',
      'main.ts': 'export const env = [import.meta.env.MODE, import.meta.env.DEV, import.meta.env.VITE_API, __VERSION__, import.meta.env.SECRET]',
    })
    const server = await startServer(root, { define: { __VERSION__: '"1.2.3"' } })
    const { text } = await get(server, '/main.ts')
    expect(text).toContain('export const env = ["development", true, "https://api.example.com", "1.2.3", {')
    expect(text).not.toContain('not-exposed') // only VITE_* variables reach client code
  })

  test('an import that resolves to nothing is a 500 that says where', async () => {
    const server = await startServer(createProject({ 'main.ts': `import './missing'` }))
    const { status, text } = await get(server, '/main.ts')
    expect(status).toBe(500)
    expect(text).toContain('Failed to resolve import "./missing" from "main.ts". Does the file exist?')
  })

  test('a syntax error names the plugin and the file', async () => {
    const server = await startServer(createProject({ 'main.js': `export const = 1` }))
    const { status, text } = await get(server, '/main.js')
    expect(status).toBe(500)
    expect(text).toMatch(/\[plugin vite:import-analysis\] .*main\.js: Failed to parse/)
  })
})

describe('the module graph', () => {
  test('import analysis records edges, accepted deps and self-acceptance', async () => {
    const server = await startServer(
      createProject({
        'main.ts': `import { a } from './a.ts'\nimport { b } from './b.ts'\nimport.meta.hot.accept('./a.ts', () => {})`,
        'a.ts': `export const a = 1`,
        'b.ts': `export const b = 2\nif (import.meta.hot) import.meta.hot.accept()`,
      }),
    )
    const main = await get(server, '/main.ts')
    expect(main.text).toContain(`import.meta.hot.accept("/a.ts", () => {})`)
    await get(server, '/b.ts')
    const graph = server.moduleGraph
    const [mainNode, aNode, bNode] = ['/main.ts', '/a.ts', '/b.ts'].map((url) => graph.getModuleByUrl(url)!)
    expect([...mainNode!.importedModules].map((m) => m.url)).toEqual(['/a.ts', '/b.ts'])
    expect([...aNode!.importers]).toEqual([mainNode])
    expect([...mainNode!.acceptedHmrDeps]).toEqual([aNode])
    expect(bNode!.isSelfAccepting).toBe(true)
    expect(mainNode!.isSelfAccepting).toBe(false)
    expect(aNode!.isSelfAccepting).toBeUndefined() // never requested: not analyzed yet
    expect(graph.getModulesByFile(aNode!.file!)).toEqual(new Set([aNode]))
  })

  test('a module without import.meta.hot gets no hot context', async () => {
    const server = await startServer(createProject({ 'main.ts': `export const x = 1` }))
    expect((await get(server, '/main.ts')).text).toBe('export const x = 1')
  })
})

describe('dependency pre-bundling', () => {
  const deps = {
    'node_modules/cjs-lib/package.json': JSON.stringify({ name: 'cjs-lib', main: 'index.js' }),
    'node_modules/cjs-lib/index.js': `const util = require('./util.js')\nmodule.exports = { add: util.add, version: '1.0' }`,
    'node_modules/cjs-lib/util.js': `exports.add = (a, b) => a + b`,
    'node_modules/esm-lib/package.json': JSON.stringify({
      name: 'esm-lib',
      exports: { '.': { require: './index.cjs', import: './index.js' } },
    }),
    'node_modules/esm-lib/index.js': `export { a } from './a.js'\nexport { b } from './b.js'`,
    'node_modules/esm-lib/a.js': `export const a = 'a'`,
    'node_modules/esm-lib/b.js': `export const b = 'b'`,
  }
  const files = {
    ...deps,
    'index.html': `<script type="module" src="/main.ts"></script>`,
    'main.ts': `import lib, { add } from 'cjs-lib'\nimport { a, b } from 'esm-lib'\nexport const result = [add(1, 2), lib.version, a, b]`,
  }

  test('the scan finds the bare imports, and each dep becomes one ES module', async () => {
    const root = createProject(files)
    const server = await startServer(root)
    const { optimized, browserHash } = server.depsOptimizer!.metadata
    expect(Object.keys(optimized).sort()).toEqual(['cjs-lib', 'esm-lib'])
    expect(optimized['cjs-lib']).toMatchObject({ needsInterop: true, src: `${root}/node_modules/cjs-lib/index.js` })
    expect(optimized['esm-lib']).toMatchObject({ needsInterop: false, src: `${root}/node_modules/esm-lib/index.js` })

    // The bundled files run on their own: try them in Node.
    const cjs = await import(pathToFileURL(optimized['cjs-lib']!.file).href)
    expect(cjs.default.add(2, 3)).toBe(5)
    const esm = await import(pathToFileURL(optimized['esm-lib']!.file).href)
    expect([esm.a, esm.b]).toEqual(['a', 'b'])

    const { text } = await get(server, '/main.ts')
    expect(text).toContain(
      `import __vite__cjsImport0 from "/node_modules/.vite/deps/cjs-lib.js?v=${browserHash}"; ` +
        `const lib = __vite__cjsImport0.__esModule ? __vite__cjsImport0.default : __vite__cjsImport0; ` +
        `const add = __vite__cjsImport0["add"]`,
    )
    expect(text).toContain(`import { a, b } from "/node_modules/.vite/deps/esm-lib.js?v=${browserHash}"`)
    const dep = await get(server, `/node_modules/.vite/deps/esm-lib.js?v=${browserHash}`)
    expect(dep.headers.get('cache-control')).toBe('max-age=31536000,immutable')
  })

  test('the next start reuses the cache, until the lockfile changes', async () => {
    const root = createProject({ ...files, 'package-lock.json': '{"v":1}' })
    const first = await startServer(root)
    const { browserHash } = first.depsOptimizer!.metadata
    await first.close()
    const second = await startServer(root)
    expect(second.depsOptimizer!.metadata.browserHash).toBe(browserHash)
    await second.close()
    writeFiles(root, { 'package-lock.json': '{"v":2}' })
    const third = await startServer(root)
    expect(third.depsOptimizer!.metadata.browserHash).not.toBe(browserHash)
  })

  test('a dep the scan missed is bundled when found, and the page reloads', async () => {
    const root = createProject({ ...files, 'late.ts': `import { a } from 'esm-lib'\nimport { add } from 'cjs-lib'` })
    writeFiles(root, { 'main.ts': `export const nothing = 1` }) // the scan finds no deps
    const server = await startServer(root)
    expect(server.depsOptimizer!.metadata.optimized).toEqual({})
    const hmr = await connectHMR(server)
    const reload = hmr.next('full-reload')
    const { text } = await get(server, '/late.ts')
    await reload
    expect(text).toContain('/node_modules/.vite/deps/esm-lib.js?v=')
    expect(Object.keys(server.depsOptimizer!.metadata.optimized).sort()).toEqual(['cjs-lib', 'esm-lib'])
    expect(fs.existsSync(`${root}/node_modules/.vite/deps/cjs-lib.js`)).toBe(true)
  })
})

describe('config', () => {
  test('vite.config.ts is loaded; plugins run in order: pre, Vite core, normal, post', async () => {
    const root = createProject({
      'vite.config.ts': [
        `const tag = (name: string, enforce?: 'pre' | 'post') => ({`,
        `  name, enforce,`,
        `  transform(code: string, id: string) { if (id.endsWith('main.ts')) return code + '\\n// ' + name },`,
        `})`,
        `export default { plugins: [tag('normal'), tag('post', 'post'), [tag('pre', 'pre')]] }`,
      ].join('\n'),
      'main.ts': `const typed: number = 1`,
    })
    const config = await resolveConfig({ root, logLevel: 'silent' }, 'serve')
    expect(config.plugins.map((p) => p.name)).toEqual([
      'pre',
      'vite:resolve',
      'vite:css',
      'vite:typescript',
      'vite:json',
      'vite:asset',
      'normal',
      'vite:define',
      'vite:html',
      'post',
      'vite:import-analysis',
    ])
    const server = await startServer(root)
    expect((await get(server, '/main.ts')).text).toMatch(/const typed {9}= 1\n\/\/ pre\n\/\/ normal\n\/\/ post$/)
  })

  test('the config hook can change the config; `apply` picks the command', async () => {
    const root = createProject({})
    const plugin: Plugin = { name: 'p', config: () => ({ define: { A: '1' } }) }
    const buildOnly: Plugin = { name: 'build-only', apply: 'build' }
    const config = await resolveConfig({ root, configFile: false, plugins: [plugin, buildOnly] }, 'serve')
    expect(config.define).toEqual({ A: '1' })
    expect(config.plugins.map((p) => p.name)).not.toContain('build-only')
  })
})
