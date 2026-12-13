import { describe, expect, test } from 'vitest'
import { bundle } from './helpers.ts'

describe('tree shaking', () => {
  test('keeps what the entry exports and what it references, drops the rest', async () => {
    const { code, run } = await bundle({
      'main.js': `import { used } from './lib.js'\nexport const answer = used()`,
      'lib.js': [
        'const helper = () => 21',
        'export function used() { return helper() * 2 }',
        'export function unused() { return "never" }',
        'const alsoUnused = { big: [1, 2, 3] }',
      ].join('\n'),
    })
    const out = code('main')
    expect(out).toContain('function used()')
    expect(out).toContain('const helper')
    expect(out).not.toContain('unused')
    expect((await run('main.js')).exports.answer).toBe(42)
  })

  test('keeps statements with side effects, even in modules imported for nothing', async () => {
    const { code, run } = await bundle({
      'main.js': `import './polyfill.js'\nlog.push('main')`,
      'polyfill.js': 'log.push("polyfill")\nexport const notUsed = 1\nglobalThis.patched = true',
    })
    expect(code('main')).not.toContain('notUsed')
    expect((await run('main.js')).log).toEqual(['polyfill', 'main'])
  })

  test('a call is a side effect unless marked /*#__PURE__*/', async () => {
    const { code } = await bundle({
      'main.js': `import './lib.js'`,
      'lib.js': [
        'function make(x) { return { x } }',
        'export const pure = /*#__PURE__*/ make(1)',
        'export const impure = make(2)',
        'export const read = globalThis.something', // a property read may run a getter
      ].join('\n'),
    })
    const out = code('main')
    expect(out).not.toContain('const pure')
    expect(out).toContain('const impure = make(2)')
    expect(out).toContain('const read = globalThis.something')
  })

  test('a package with "sideEffects": false is dropped unless something of it is used', async () => {
    const pkg = {
      'node_modules/pure-lib/package.json': JSON.stringify({ name: 'pure-lib', sideEffects: false, module: 'index.js' }),
      'node_modules/pure-lib/index.js': 'log.push("pure-lib ran")\nexport const value = "v"\nexport const other = "o"',
    }
    const unused = await bundle({ ...pkg, 'main.js': `import { value } from 'pure-lib'\nlog.push('main')` })
    expect(unused.code('main')).not.toContain('pure-lib')
    expect((await unused.run('main.js')).log).toEqual(['main'])

    const used = await bundle({ ...pkg, 'main.js': `import { value } from 'pure-lib'\nlog.push(value)` })
    expect((await used.run('main.js')).log).toEqual(['pure-lib ran', 'v'])
    expect(used.code('main')).not.toContain('other')
  })
})

describe('scope hoisting', () => {
  test('modules share one scope: clashing names are renamed, first come first served', async () => {
    const { code, run } = await bundle({
      'main.js': `import { count as a } from './a.js'\nimport { count as b } from './b.js'\nconst count = 'main'\nexport const all = [a, b, count]`,
      'a.js': `export const count = 'a'`,
      'b.js': `export const count = 'b'`,
    })
    const out = code('main')
    expect(out).toContain(`const count = 'a'`)
    expect(out).toContain(`const count$1 = 'b'`)
    expect(out).toContain(`const count$2 = 'main'`)
    expect(out).toContain('const all = [count, count$1, count$2]')
    expect((await run('main.js')).exports.all).toEqual(['a', 'b', 'main'])
  })

  test('a new name is never one an inner scope would capture', async () => {
    const { run } = await bundle({
      'main.js': [
        `import { value } from './dep.js'`,
        `const local = 'main'`,
        // `value$1` is a local here: the renamed import must not be called that.
        `export function read() { const value$1 = 'inner'; return [value, value$1, local] }`,
        `const value$2 = 'x'; export { value$2 }`,
      ].join('\n'),
      'dep.js': `const value = 'shadowed'\nexport { value as other }\nconst v = 'dep'\nexport { v as value }`,
    })
    const { exports } = await run('main.js')
    expect(exports.read()).toEqual(['dep', 'inner', 'main'])
  })

  test('shorthand properties keep their key when the variable is renamed', async () => {
    const { code, run } = await bundle({
      'main.js': `import { name as dep } from './dep.js'\nconst name = 'main'\nexport const obj = { name, dep }`,
      'dep.js': `export const name = 'dep'`,
    })
    expect(code('main')).toContain('{ name: name$1, dep: name }')
    expect((await run('main.js')).exports.obj).toEqual({ name: 'main', dep: 'dep' })
  })
})

describe('exports and imports', () => {
  test('every export form', async () => {
    const { run } = await bundle({
      'main.js': [
        `import def from './expr.js'`,
        `import fn from './fn.js'`,
        `import Klass, { helper } from './klass.js'`,
        `import * as ns from './ns.js'`,
        `export { renamed, star, starNs } from './reexport.js'`,
        `export const results = [def, fn(), new Klass().name, helper(), ns.a, Object.keys(ns)]`,
      ].join('\n'),
      'expr.js': 'export default 6 * 7',
      'fn.js': 'export default function () { return "anonymous" }',
      'klass.js': 'export default class Named { name = "class" }\nexport function helper() { return new Named().name }',
      'ns.js': 'export const a = 1\nexport let b = 2',
      'reexport.js': `const original = 'r'\nexport { original as renamed }\nexport * from './star.js'\nexport * as starNs from './star.js'`,
      'star.js': `export const star = 'star'\nexport default 'not re-exported by *'`,
    })
    const { exports } = await run('main.js')
    expect(exports.results).toEqual([42, 'anonymous', 'class', 'class', 1, ['a', 'b']])
    expect(exports.renamed).toBe('r')
    expect(exports.star).toBe('star')
    expect({ ...exports.starNs }).toEqual({ default: 'not re-exported by *', star: 'star' })
  })

  test('a missing export is an error that names both modules', async () => {
    await expect(
      bundle({ 'main.js': `import { nope } from './dep.js'\nnope()`, 'dep.js': 'export const yes = 1' }),
    ).rejects.toThrow(/"nope" is not exported by ".*dep\.js", imported by ".*main\.js"/)
  })

  test('modules run in import order, each after its own imports, once', async () => {
    const { run } = await bundle({
      'main.js': `import './a.js'\nimport './b.js'\nlog.push('main')`,
      'a.js': `import './shared.js'\nlog.push('a')`,
      'b.js': `import './shared.js'\nlog.push('b')`,
      'shared.js': `log.push('shared')`,
    })
    expect((await run('main.js')).log).toEqual(['shared', 'a', 'b', 'main'])
  })

  test('import cycles work when bindings are read after evaluation', async () => {
    const { run } = await bundle({
      'main.js': `import { isEven } from './even.js'\nexport const result = [isEven(4), isEven(7)]`,
      'even.js': `import { isOdd } from './odd.js'\nexport function isEven(n) { return n === 0 || isOdd(n - 1) }`,
      'odd.js': `import { isEven } from './even.js'\nexport function isOdd(n) { return n !== 0 && isEven(n - 1) }`,
    })
    expect((await run('main.js')).exports.result).toEqual([true, false])
  })

  test('external imports stay imports', async () => {
    const { code } = await bundle(
      { 'main.js': `import { readFileSync } from 'node:fs'\nimport path from 'node:path'\nexport const f = [readFileSync, path]` },
      'main.js',
      { external: (source) => source.startsWith('node:') },
    )
    expect(code('main')).toContain(`import { readFileSync } from 'node:fs';`)
    expect(code('main')).toContain(`import path from 'node:path';`)
  })
})

describe('code splitting', () => {
  test('a dynamic import becomes its own chunk, loaded on demand', async () => {
    const { chunks, code, run } = await bundle({
      'main.js': `log.push('main')\nexport const load = () => import('./page.js')`,
      'page.js': `log.push('page')\nexport const title = 'Page'`,
    })
    expect(chunks.map((c) => c.fileName).sort()).toEqual([expect.stringMatching(/^main\.js$/), expect.stringMatching(/^page-[0-9a-f]{8}\.js$/)])
    const page = chunks.find((c) => c.name === 'page')!
    expect(page.isDynamicEntry).toBe(true)
    expect(code('main')).toContain(`import('./${page.fileName}')`)
    const { exports, log } = await run('main.js')
    expect(log).toEqual(['main'])
    expect((await exports.load()).title).toBe('Page')
    expect(log).toEqual(['main', 'page'])
  })

  test('a module two entries need goes to a shared chunk, and runs once', async () => {
    const { chunks, code, run } = await bundle(
      {
        'a.js': `import { shared } from './shared.js'\nimport './only-a.js'\nexport const a = shared + 'A'`,
        'b.js': `import { shared } from './shared.js'\nexport const b = shared + 'B'`,
        'shared.js': `log.push('shared')\nexport const shared = 's'`,
        'only-a.js': `log.push('only-a')`,
      },
      ['a.js', 'b.js'],
    )
    expect(chunks).toHaveLength(3)
    const shared = chunks.find((c) => c.name === 'shared')!
    expect(shared.moduleIds.map((id) => id.split('/').pop())).toEqual(['shared.js'])
    expect(code('a.js')).toContain(`import { shared } from './${shared.fileName}';`)
    expect(code('a.js')).toContain('only-a') // only one entry needs it: it stays there
    expect(shared.code).toContain('export { shared };')
    await run('a.js')
    const { exports, log } = await run('b.js')
    expect(exports.b).toBe('sB')
    expect(log).toEqual([]) // already ran: modules are cached by URL
  })

  test('chunk file names carry a hash of their content', async () => {
    const files = {
      'main.js': `export const load = () => import('./page.js')`,
      'page.js': `export const v = 1`,
    }
    const first = await bundle(files)
    const same = await bundle(files)
    const changed = await bundle({ ...files, 'page.js': 'export const v = 2' })
    const pageFile = (b: typeof first) => b.chunks.find((c) => c.name === 'page')!.fileName
    expect(pageFile(same)).toBe(pageFile(first))
    expect(pageFile(changed)).not.toBe(pageFile(first))
  })
})

describe('CommonJS', () => {
  const pkg = {
    'node_modules/legacy/package.json': JSON.stringify({ name: 'legacy', main: 'index.js' }),
    'node_modules/legacy/index.js': `const helper = require('./helper.js')\nlog.push('legacy ran')\nmodule.exports = { greet: (n) => helper.prefix + n }`,
    'node_modules/legacy/helper.js': `exports.prefix = 'hello '`,
    'node_modules/transpiled/package.json': JSON.stringify({ name: 'transpiled', main: 'index.js' }),
    'node_modules/transpiled/index.js': `Object.defineProperty(exports, '__esModule', { value: true })\nexports.default = 'the default'\nexports.named = 'named'`,
  }

  test('a CommonJS module is wrapped in a function, run on first require', async () => {
    const { code, run } = await bundle({
      ...pkg,
      'main.js': `import legacy, { greet } from 'legacy'\nexport const result = [legacy.greet('a'), greet('b')]`,
    })
    const out = code('main')
    expect(out).toContain('var require_helper = __commonJS((exports, module) => {')
    expect(out).toContain('const helper = require_helper()')
    expect(out).toContain('var import_legacy = __toESM(require_legacy());')
    expect(out).toContain('import_legacy.default.greet')
    const { exports, log } = await run('main.js')
    expect(exports.result).toEqual(['hello a', 'hello b'])
    expect(log).toEqual(['legacy ran'])
  })

  test('__esModule: the default import is exports.default', async () => {
    const { run } = await bundle({
      ...pkg,
      'main.js': `import def, { named } from 'transpiled'\nexport const result = [def, named]`,
    })
    expect((await run('main.js')).exports.result).toEqual(['the default', 'named'])
  })

  test('a CommonJS entry exports module.exports as its default', async () => {
    const { code, run } = await bundle(pkg, { legacy: 'node_modules/legacy/index.js' })
    expect(code('legacy')).toContain('export default require_legacy();')
    expect((await run('legacy.js')).exports.default.greet('c')).toBe('hello c')
  })
})
