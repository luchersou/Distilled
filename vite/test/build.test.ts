import fs from 'node:fs'
import { pathToFileURL } from 'node:url'
import { describe, expect, test } from 'vitest'
import { build } from '../src/build.ts'
import { type UserConfig, loadEnv, mergeConfig } from '../src/config.ts'
import type { OutputChunk } from '../src/rollup/types.ts'
import { createProject, writeFiles } from './helpers.ts'

const app = {
  'index.html': [
    '<!doctype html>',
    '<html>',
    '  <head>',
    '    <link rel="stylesheet" href="/src/base.css">',
    '    <script type="module" src="/src/main.ts"></script>',
    '  </head>',
    '  <body></body>',
    '</html>',
  ].join('\n'),
  'src/main.ts': [
    `import { format } from './format.ts'`,
    `import { title } from './data.json'`,
    `import logo from './logo.svg'`,
    `import './app.css'`,
    `globalThis.result = { text: format(title), logo, prod: import.meta.env.PROD, hot: !!import.meta.hot }`,
    `globalThis.loadPage = () => import('./page.ts')`,
  ].join('\n'),
  'src/format.ts': `export const format = (s: string): string => s.toUpperCase()\nexport const unused = (n: number) => n`,
  'src/page.ts': `import { format } from './format.ts'\nexport default format('page')`,
  'src/data.json': `{ "title": "built", "description": "not imported" }`,
  'src/logo.svg': `<svg xmlns="http://www.w3.org/2000/svg"></svg>`,
  'src/base.css': `body { margin: 0 }`,
  'src/app.css': `h1 { color: red }`,
}

async function buildApp(files: Record<string, string> = app, config: UserConfig = {}) {
  const root = createProject(files)
  const output = await build({ root, logLevel: 'silent', configFile: false, ...config })
  const chunks = Object.values(output).filter((o): o is OutputChunk => o.type === 'chunk')
  const read = (file: string) => fs.readFileSync(`${root}/${config.build?.outDir ?? 'dist'}/${file}`, 'utf8')
  return { root, output, chunks, read, files: Object.keys(output).sort() }
}

describe('vite build', () => {
  test('dist/: index.html, then hashed JS, CSS and assets under assets/', async () => {
    const { files } = await buildApp()
    expect(files).toEqual([
      expect.stringMatching(/^assets\/index-[0-9a-f]{8}\.css$/),
      expect.stringMatching(/^assets\/index-[0-9a-f]{8}\.js$/),
      expect.stringMatching(/^assets\/logo-[0-9a-f]{8}\.svg$/),
      expect.stringMatching(/^assets\/page-[0-9a-f]{8}\.js$/),
      'index.html',
    ])
  })

  test('index.html points at the output files', async () => {
    const { read, chunks, files } = await buildApp()
    const entry = chunks.find((c) => c.isEntry)!
    const css = files.find((f) => f.endsWith('.css'))
    expect(read('index.html')).toBe(
      [
        '<!doctype html>',
        '<html>',
        '  <head>',
        `    <script type="module" crossorigin src="/${entry.fileName}"></script>`,
        `    <link rel="stylesheet" crossorigin href="/${css}">`,
        '  </head>',
        '  <body></body>',
        '</html>',
      ].join('\n'),
    )
  })

  test('the CSS of every module, in the order the page loads it', async () => {
    const { read, files } = await buildApp()
    expect(read(files.find((f) => f.endsWith('.css'))!)).toBe('body { margin: 0 }\nh1 { color: red }\n')
  })

  test('the JS: types stripped, tree-shaken, env replaced, and it runs', async () => {
    const { root, chunks, files } = await buildApp()
    const entry = chunks.find((c) => c.isEntry)!
    expect(entry.code).not.toContain('unused')
    expect(entry.code).not.toContain('not imported') // the JSON key nobody imported
    expect(entry.code).toContain('const format = (s) => s.toUpperCase()')
    expect(entry.code).toContain('prod: true')

    // The page's entry is index.html: main.ts's exports are nobody's, it talks through globals.
    await import(pathToFileURL(`${root}/dist/${entry.fileName}`).href)
    expect(globalThis.result).toEqual({
      text: 'BUILT',
      logo: `/${files.find((f) => f.endsWith('.svg'))}`,
      prod: true,
      hot: false,
    })
    expect((await globalThis.loadPage()).default).toBe('PAGE')
  })

  test('the dynamic import is its own chunk, and the shared module goes to a third', async () => {
    const { chunks } = await buildApp()
    const page = chunks.find((c) => c.name === 'page')!
    expect(page.isDynamicEntry).toBe(true)
    expect(page.imports).toEqual([chunks.find((c) => c.isEntry)!.fileName])
  })

  test('a change in one file changes only the hashes that depend on it', async () => {
    const before = (await buildApp()).files
    const after = (await buildApp({ ...app, 'src/page.ts': app['src/page.ts'].replace(`'page'`, `'changed'`) })).files
    const changed = after.filter((f) => !before.includes(f))
    expect(changed).toEqual([expect.stringMatching(/^assets\/page-/)])
  })

  test('base, define, build.outDir and external', async () => {
    const { root, read, chunks } = await buildApp(
      {
        'index.html': `<script type="module" src="./main.js"></script>`,
        'main.js': `import fs from 'node:fs'\nglobalThis.v = [__VERSION__, fs]`,
      },
      { base: '/app/', define: { __VERSION__: '"2.0"' }, build: { outDir: 'out', external: ['node:fs'] } },
    )
    const entry = chunks[0]!
    expect(read('index.html')).toContain(`src="/app/${entry.fileName}"`)
    expect(entry.code).toContain(`import fs from 'node:fs';`)
    expect(entry.code).toContain('globalThis.v = ["2.0", fs]')
    expect(fs.existsSync(`${root}/dist`)).toBe(false)
  })

  test('vite.config.ts and its plugins take part', async () => {
    const root = createProject(app)
    writeFiles(root, {
      'vite.config.ts': [
        `export default ({ mode }: { mode: string }) => ({`,
        `  plugins: [{`,
        `    name: 'banner',`,
        `    renderChunk: (code: string) => '/* built in ' + mode + ' */\\n' + code,`,
        `  }],`,
        `})`,
      ].join('\n'),
    })
    const output = await build({ root, logLevel: 'silent' })
    const entry = Object.values(output).find((o): o is OutputChunk => o.type === 'chunk' && o.isEntry)!
    expect(entry.code.startsWith('/* built in production */\n')).toBe(true)
  })
})

describe('config helpers', () => {
  test('mergeConfig: objects merge, arrays concatenate', () => {
    expect(
      mergeConfig({ a: { b: 1, list: [1] }, keep: true } as any, { a: { c: 2, list: [2] }, keep: undefined } as any),
    ).toEqual({ a: { b: 1, c: 2, list: [1, 2] }, keep: true })
  })

  test('loadEnv: later files win, only VITE_* are kept', () => {
    const root = createProject({
      '.env': 'VITE_A=base\nVITE_B="quoted"\nDB_PASSWORD=secret',
      '.env.production': 'VITE_A=prod',
    })
    expect(loadEnv('production', root)).toEqual({ VITE_A: 'prod', VITE_B: 'quoted' })
    expect(loadEnv('development', root)).toEqual({ VITE_A: 'base', VITE_B: 'quoted' })
  })
})

declare global {
  var result: unknown
  var loadPage: () => Promise<{ default: string }>
}
