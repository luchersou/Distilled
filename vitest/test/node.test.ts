import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parseArgs } from '../src/node/cli.ts'
import { ModuleGraph } from '../src/node/watcher.ts'
import { project } from './helpers.ts'

const counter = `
export let count = 0
export const increment = () => ++count
`

describe('the pool', () => {
  it('runs each file in its own worker: module state is not shared', async () => {
    const test = (name: string) => `
import { expect, test } from 'vitest'
import { increment } from './counter.ts'
test('${name}', () => {
  expect(increment()).toBe(1)
})
`
    const p = project({ 'counter.ts': counter, 'a.test.ts': test('a'), 'b.test.ts': test('b'), 'c.test.ts': test('c') })
    const { vitest } = p.vitest()
    const files = await vitest.start()
    expect(files.map((f) => f.name)).toEqual(['a.test.ts', 'b.test.ts', 'c.test.ts'])
    expect(vitest.hasFailed()).toBe(false)
  })

  it('a file that fails to import fails as a whole; the others still run', async () => {
    const p = project({
      'broken.test.ts': "import { missing } from './nowhere.ts'\n",
      'ok.test.ts': "import { test } from 'vitest'\ntest('ok', () => {})\n",
    })
    const { vitest, output } = p.vitest()
    const files = await vitest.start()
    expect(files.map((f) => [f.name, f.result?.state])).toEqual([
      ['broken.test.ts', 'fail'],
      ['ok.test.ts', 'pass'],
    ])
    expect(output()).toContain('Failed Suites 1')
    expect(output()).toContain('Cannot find module')
  })

  it('reports errors thrown outside of any test', async () => {
    const p = project({
      'late.test.ts': "import { test } from 'vitest'\ntest('leaves a rejection behind', () => {\n  Promise.reject(new Error('nobody awaited me'))\n})\n",
    })
    const { vitest, output } = p.vitest()
    await vitest.start()
    expect(vitest.hasFailed()).toBe(true)
    expect(output()).toContain('Unhandled Errors 1')
    expect(output()).toContain('nobody awaited me')
  })
})

describe('the reporter', () => {
  it('a line per file, the failures with diff and code frame, a summary', async () => {
    const p = project({
      'math.test.ts': [
        "import { describe, expect, it } from 'vitest'",
        "describe('math', () => {",
        "  it('adds', () => expect(1 + 1).toBe(2))",
        "  it('multiplies', () => {",
        '    expect({ result: 2 * 3 }).toEqual({ result: 5 })',
        '  })',
        "  it.skip('divides', () => {})",
        "  it.todo('roots')",
        '})',
        '',
      ].join('\n'),
      'ok.test.ts': "import { test } from 'vitest'\ntest('ok', () => {})\n",
    })
    const { vitest, output } = p.vitest({ maxWorkers: 1 })
    await vitest.start()
    const text = output().replace(/\d+ms/g, 'Xms')
    expect(text).toContain(' ❯ math.test.ts (4 tests | 1 failed | 2 skipped) Xms\n   × math > multiplies Xms\n     → expected { result: 6 } to deeply equal { result: 5 }\n')
    expect(text).toContain(' ✓ ok.test.ts (1 test) Xms\n')
    expect(text).toContain(
      [
        ' FAIL  math.test.ts > math > multiplies',
        'AssertionError: expected { result: 6 } to deeply equal { result: 5 }',
        '',
        '- Expected',
        '+ Received',
        '',
        '  {',
        '-   "result": 5,',
        '+   "result": 6,',
        '  }',
        '',
        ' ❯ math.test.ts:5:31',
        "      3|   it('adds', () => expect(1 + 1).toBe(2))",
        "      4|   it('multiplies', () => {",
        '      5|     expect({ result: 2 * 3 }).toEqual({ result: 5 })',
        '       |                               ^',
        '      6|   })',
        "      7|   it.skip('divides', () => {})",
      ].join('\n'),
    )
    expect(text).toContain(' Test Files  1 failed | 1 passed (2)\n      Tests  1 failed | 2 passed | 1 skipped | 1 todo (5)\n')
  })

  it('-t and file filters', async () => {
    const p = project({
      'a.test.ts': "import { test } from 'vitest'\ntest('login works', () => {})\ntest('logout works', () => {})\n",
      'b.test.ts': "import { test } from 'vitest'\ntest('login again', () => {})\n",
    })
    const { vitest } = p.vitest({ filters: ['a.test'], testNamePattern: 'login' })
    const files = await vitest.start()
    expect(files.map((f) => f.name)).toEqual(['a.test.ts'])
    expect(files[0]!.tasks.map((t) => [t.name, t.result?.state])).toEqual([
      ['login works', 'pass'],
      ['logout works', 'skip'],
    ])
  })

  it('the CLI arguments', () => {
    expect(parseArgs(['run', 'cart', '-t', 'total', '-u', '--root', 'app'])).toEqual({
      root: 'app',
      filters: ['cart'],
      update: true,
      watch: false,
      testNamePattern: 'total',
    })
  })
})

describe('watch mode', () => {
  it('finds the tests a module affects by walking its importers', () => {
    const graph = new ModuleGraph()
    graph.record([
      ['/p/src/money.ts', '/p/src/cart.ts'],
      ['/p/src/cart.ts', '/p/test/cart.test.ts'],
      ['/p/src/money.ts', '/p/test/money.test.ts'],
      ['/p/src/user.ts', '/p/test/user.test.ts'],
    ])
    const tests = ['/p/test/cart.test.ts', '/p/test/money.test.ts', '/p/test/user.test.ts']
    expect(graph.getAffectedTests('/p/src/money.ts', tests).sort()).toEqual(['/p/test/cart.test.ts', '/p/test/money.test.ts'])
    expect(graph.getAffectedTests('/p/src/cart.ts', tests)).toEqual(['/p/test/cart.test.ts'])
    expect(graph.getAffectedTests('/p/README.md', tests)).toEqual([])
  })

  it('learns the graph from the workers, and reruns only the affected files', async () => {
    const p = project({
      'src/money.ts': 'export const cents = (n: number) => n * 100\n',
      'src/cart.ts': "import { cents } from './money.ts'\nexport const total = (items: number[]) => cents(items.reduce((a, b) => a + b, 0))\n",
      'test/cart.test.ts': "import { expect, test } from 'vitest'\nimport { total } from '../src/cart.ts'\ntest('total', () => expect(total([1, 2])).toBe(300))\n",
      'test/money.test.ts': "import { expect, test } from 'vitest'\nimport { cents } from '../src/money.ts'\ntest('cents', () => expect(cents(1)).toBe(100))\n",
    })
    const { vitest, output } = p.vitest({ watch: true })
    await vitest.start()
    try {
      expect(vitest.graph.getImporters(join(p.root, 'src/money.ts')).map((f) => f.replace(p.root, '').replace(/\\/g, '/')).sort()).toEqual(['/src/cart.ts', '/test/money.test.ts'])

      // Change the cart: only its test runs, and it now fails.
      let next = vitest.waitForNextRun()
      p.write('src/cart.ts', "import { cents } from './money.ts'\nexport const total = (items: number[]) => cents(items.length)\n")
      let files = await next
      expect(files.map((f) => [f.name, f.result?.state])).toEqual([['test/cart.test.ts', 'fail']])
      expect(output()).toContain(' RERUN  src/cart.ts (1 test file)')

      // Change money: both tests depend on it.
      next = vitest.waitForNextRun()
      p.write('src/money.ts', 'export const cents = (n: number) => n * 100 // edited\n')
      files = await next
      expect(files.map((f) => f.name)).toEqual(['test/cart.test.ts', 'test/money.test.ts'])
      expect(output()).toContain('Waiting for file changes...')
    } finally {
      await vitest.close()
    }
  })
})
