import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { findCallSite, prepareSnapString, saveInlineSnapshots, stripSnapshotIndentation } from '../src/snapshot/inline.ts'
import { SnapshotState } from '../src/snapshot/state.ts'
import { errorOf, project, run, states } from './helpers.ts'

const tempTestFile = () => {
  const path = join(mkdtempSync(join(tmpdir(), 'snap-')), 'cart.test.ts')
  writeFileSync(path, '')
  return path
}

describe('SnapshotState', () => {
  it('writes new snapshots, then compares with them', () => {
    const file = tempTestFile()
    const first = new SnapshotState(file, 'new')
    expect(first.match({ testName: 'cart > totals', received: { total: 3 }, isInline: false }).pass).toBe(true)
    expect(first.match({ testName: 'cart > totals', received: 'second `snapshot` ${here}', isInline: false }).pass).toBe(true)
    expect(first.save()).toMatchObject({ added: 2, matched: 0 })

    const second = new SnapshotState(file, 'new')
    expect(second.match({ testName: 'cart > totals', received: { total: 3 }, isInline: false })).toEqual({ pass: true, key: 'cart > totals 1' })
    const mismatch = second.match({ testName: 'cart > totals', received: 'changed', isInline: false })
    expect(mismatch).toEqual({ pass: false, key: 'cart > totals 2', actual: '"changed"', expected: '"second `snapshot` ${here}"' })
  })

  it('the .snap file is JavaScript, keys sorted, backticks escaped', () => {
    const file = tempTestFile()
    const state = new SnapshotState(file, 'new')
    state.match({ testName: 'b', received: [1], isInline: false })
    state.match({ testName: 'a', received: 'x`y', isInline: false })
    state.save()
    expect(new SnapshotState(file, 'none')).toBeDefined()
    const text = require('node:fs').readFileSync(state.snapshotPath, 'utf8')
    expect(text).toBe(
      [
        '// Vitest Snapshot v1, https://vitest.dev/guide/snapshot.html',
        '',
        'exports[`a 1`] = `"x\\`y"`;',
        '',
        'exports[`b 1`] = `',
        '[',
        '  1,',
        ']',
        '`;',
        '',
      ].join('\n'),
    )
  })

  it('in CI nothing is written: a missing snapshot fails', () => {
    const state = new SnapshotState(tempTestFile(), 'none')
    expect(state.match({ testName: 't', received: 1, isInline: false })).toEqual({ pass: false, key: 't 1', actual: '1' })
    expect(state.save()).toMatchObject({ unmatched: 1, added: 0 })
  })

  it('-u overwrites mismatches and removes obsolete snapshots', () => {
    const file = tempTestFile()
    const first = new SnapshotState(file, 'new')
    first.match({ testName: 'kept', received: 1, isInline: false })
    first.match({ testName: 'gone', received: 1, isInline: false })
    first.save()

    const check = new SnapshotState(file, 'new')
    check.match({ testName: 'kept', received: 1, isInline: false })
    expect(check.save()).toMatchObject({ matched: 1, unchecked: 1 })

    const update = new SnapshotState(file, 'all')
    update.match({ testName: 'kept', received: 2, isInline: false })
    expect(update.save()).toMatchObject({ updated: 1, unchecked: 0 })
    const after = new SnapshotState(file, 'none')
    expect(after.match({ testName: 'kept', received: 2, isInline: false }).pass).toBe(true)
    expect(after.save()).toMatchObject({ unchecked: 0 })
  })
})

describe('inline snapshots', () => {
  it('finds the call site in a stack', () => {
    const stack = 'Error\n    at check (/model/src/expect/index.ts:1:1)\n    at file:///C:/proj/test/a.test.ts:12:31\n'
    expect(findCallSite(stack, 'C:\\proj\\test\\a.test.ts')).toEqual({ line: 12, column: 31 })
    expect(findCallSite(stack, '/elsewhere.ts')).toBeUndefined()
  })

  it('indents one level deeper than the line, and strips it back to compare', () => {
    const written = prepareSnapString('{\n  "a": 1,\n}', '    ')
    expect(written).toBe('`\n      {\n        "a": 1,\n      }\n    `')
    expect(stripSnapshotIndentation(written.slice(1, -1))).toBe('{\n  "a": 1,\n}')
    expect(prepareSnapString('"one line"', '  ')).toBe('`"one line"`')
  })

  it('rewrites the arguments of each call, from the end of the file backwards', () => {
    const code = [
      "it('a', () => {",
      '  expect(1).toMatchInlineSnapshot()',
      "  expect('x').toMatchInlineSnapshot(`\"old\"`)",
      '})',
    ].join('\n')
    const result = saveInlineSnapshots(code, [
      { snapshot: '1', file: 'f', line: 2, column: 13 },
      { snapshot: '"x (it\'s new)"', file: 'f', line: 3, column: 15 },
    ])
    expect(result).toBe(
      ["it('a', () => {", '  expect(1).toMatchInlineSnapshot(`1`)', "  expect('x').toMatchInlineSnapshot(`\"x (it's new)\"`)", '})'].join('\n'),
    )
  })
})

describe('snapshot matchers in a run', () => {
  it('fails with a diff of the stored text', async () => {
    const filepath = tempTestFile()
    await run((m) => m.test('t', () => m.expect({ a: 1 }).toMatchSnapshot()), { filepath, updateSnapshot: 'new' })
    const file = await run((m) => m.test('t', () => m.expect({ a: 2 }).toMatchSnapshot()), { filepath })
    expect(errorOf(file, 't')).toBe('Snapshot `t 1` mismatched')
    expect(file.tasks[0]!.result?.errors?.[0]?.diff).toBe('- Expected\n+ Received\n\n  {\n-   "a": 1,\n+   "a": 2,\n  }')
  })

  it('a retried test counts its snapshots from 1 again; a skipped one keeps its snapshots', async () => {
    const filepath = tempTestFile()
    let attempt = 0
    const file = await run(
      (m) => {
        m.test('flaky', { retry: 1 }, () => {
          m.expect('value').toMatchSnapshot()
          if (++attempt === 1) throw new Error('first attempt fails')
        })
      },
      { filepath, updateSnapshot: 'new' },
    )
    expect(states(file)).toEqual({ flaky: 'pass' })
    const again = await run((m) => m.test.skip('flaky', () => {}), { filepath })
    expect(states(again)).toEqual({ flaky: 'skip' })
  })

  it('toMatchInlineSnapshot and toThrowErrorMatchingSnapshot in a real file', async () => {
    const p = project({
      'math.test.ts': [
        "import { expect, test } from 'vitest'",
        '',
        "test('inline', () => {",
        "  expect({ sum: 1 + 2, list: ['a'] }).toMatchInlineSnapshot()",
        "  expect('short').toMatchInlineSnapshot()",
        '})',
        '',
        "test('throws', () => {",
        "  expect(() => JSON.parse('{')).toThrowErrorMatchingSnapshot()",
        '})',
        '',
      ].join('\n'),
    })
    const { vitest } = p.vitest()
    await vitest.start()
    expect(p.read('math.test.ts')).toContain(
      ['  expect({ sum: 1 + 2, list: [\'a\'] }).toMatchInlineSnapshot(`', '    {', '      "list": [', '        "a",', '      ],', '      "sum": 3,', '    }', '  `)', "  expect('short').toMatchInlineSnapshot(`\"short\"`)"].join('\n'),
    )
    expect(p.read('__snapshots__/math.test.ts.snap')).toContain('exports[`throws 1`] = `"Expected property name or \'}\' in JSON at position 1 (line 1 column 2)"`;')

    // The second run reads them back: everything matches, nothing is written.
    const second = p.vitest({ ci: true })
    await second.vitest.start()
    expect(second.vitest.hasFailed()).toBe(false)
    expect(second.output()).not.toContain('Snapshots')
  })
})
