import { describe, expect, it } from 'vitest'
import { formatTitle } from '../src/runner/suite.ts'
import { getUsedProps } from '../src/runner/fixture.ts'
import { errorOf, run, states, tests } from './helpers.ts'

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

describe('collection', () => {
  it('builds the whole tree before running anything', async () => {
    const order: string[] = []
    const file = await run((m) => {
      m.describe('outer', () => {
        order.push('collect outer')
        m.test('a', () => void order.push('run a'))
        m.describe('inner', async () => {
          await sleep(1)
          order.push('collect inner')
          m.test('b', () => void order.push('run b'))
        })
      })
      m.test('c', () => void order.push('run c'))
    })
    expect(order).toEqual(['collect outer', 'collect inner', 'run a', 'run b', 'run c'])
    expect(file.tasks.map((t) => t.name)).toEqual(['outer', 'c'])
    expect(tests(file).map((t) => t.id)).toEqual([`${file.id}_0_0`, `${file.id}_0_1_0`, `${file.id}_1`])
  })

  it('fails the file when importing it throws', async () => {
    const file = await run(() => {
      throw new SyntaxError('Unexpected token')
    })
    expect(file.result?.state).toBe('fail')
    expect(file.result?.errors?.[0]?.message).toBe('Unexpected token')
    expect(file.tasks).toEqual([])
  })

  it('.only anywhere skips everything not on the path to it', async () => {
    const file = await run((m) => {
      m.test('a', () => {})
      m.describe('s', () => {
        m.test.only('b', () => {})
        m.test('c', () => {})
      })
      m.describe.only('t', () => {
        m.test('d', () => {})
      })
    })
    expect(states(file)).toEqual({ a: 'skip', 's > b': 'pass', 's > c': 'skip', 't > d': 'pass' })
  })

  it('skip, todo, skipIf, runIf, and a test without a body', async () => {
    const file = await run((m) => {
      m.test.skip('skipped', () => {})
      m.test.todo('later')
      m.test('no body')
      m.test.skipIf(true)('skipIf true', () => {})
      m.test.runIf(true)('runIf true', () => {})
      m.describe.skip('suite', () => {
        m.test('inside', () => {})
      })
    })
    expect(states(file)).toEqual({
      skipped: 'skip',
      later: 'todo',
      'no body': 'todo',
      'skipIf true': 'skip',
      'runIf true': 'pass',
      'suite > inside': 'skip',
    })
  })

  it('-t runs only the tests whose full name matches', async () => {
    const file = await run(
      (m) => {
        m.describe('cart', () => {
          m.test('total', () => {})
          m.test('discount', () => {})
        })
        m.test('total alone', () => {})
      },
      { config: { testNamePattern: /cart total/ } },
    )
    expect(states(file)).toEqual({ 'cart > total': 'pass', 'cart > discount': 'skip', 'total alone': 'skip' })
  })

  it('formats each titles printf-style, or from object keys', () => {
    expect(formatTitle('add(%i, %i) = %s', [1.5, 2, 3], 0)).toBe('add(1, 2) = 3')
    expect(formatTitle('%s and %s, %d%%', ['a', { b: 1 }, 50], 0)).toBe('a and { b: 1 }, 50%')
    expect(formatTitle('case %# of %j', [[1]], 4)).toBe('case 4 of [1]')
    expect(formatTitle('$name is $age.years', [{ name: 'Ada', age: { years: 36 } }], 0)).toBe("'Ada' is 36")
  })

  it('each passes the case as arguments', async () => {
    const seen: unknown[] = []
    await run((m) => {
      m.test.each([
        [1, 2],
        [3, 4],
      ])('pair %i %i', (a, b) => void seen.push([a, b]))
      m.test.each(['x', 'y'])('letter %s', (letter) => void seen.push(letter))
    })
    expect(seen).toEqual([[1, 2], [3, 4], 'x', 'y'])
  })
})

describe('hooks', () => {
  it('beforeEach outside in, afterEach inside out, cleanups last', async () => {
    const log: string[] = []
    await run((m) => {
      m.beforeAll(() => {
        log.push('beforeAll')
        return () => void log.push('beforeAll cleanup')
      })
      m.afterAll(() => void log.push('afterAll'))
      m.beforeEach(() => {
        log.push('before 1')
        return () => void log.push('cleanup 1')
      })
      m.afterEach(() => void log.push('after 1'))
      m.afterEach(() => void log.push('after 2'))
      m.describe('inner', () => {
        m.beforeEach(() => void log.push('inner before'))
        m.afterEach(() => void log.push('inner after'))
        m.test('t', () => {
          log.push('test')
          m.onTestFinished(() => void log.push('finished'))
        })
      })
    })
    expect(log).toEqual([
      'beforeAll',
      'before 1',
      'inner before',
      'test',
      'inner after',
      'after 2',
      'after 1',
      'cleanup 1',
      'finished',
      'afterAll',
      'beforeAll cleanup',
    ])
  })

  it('a failing beforeAll skips the suite and still runs afterAll', async () => {
    const log: string[] = []
    const file = await run((m) => {
      m.describe('db', () => {
        m.beforeAll(() => {
          throw new Error('cannot connect')
        })
        m.afterAll(() => void log.push('afterAll'))
        m.test('query', () => void log.push('query'))
      })
      m.test('other', () => {})
    })
    const suite = file.tasks[0]!
    expect(suite.result?.state).toBe('fail')
    expect(suite.result?.errors?.[0]?.message).toBe('cannot connect')
    expect(states(file)).toEqual({ 'db > query': 'skip', other: 'pass' })
    expect(log).toEqual(['afterAll'])
  })

  it('a failing afterEach fails the test; onTestFailed runs only then', async () => {
    const log: string[] = []
    const file = await run((m) => {
      m.afterEach(({ task }) => {
        if (task.name === 'b') throw new Error('teardown broke')
      })
      m.test('a', ({ onTestFailed }) => onTestFailed(() => void log.push('a failed')))
      m.test('b', ({ onTestFailed }) => onTestFailed(() => void log.push('b failed')))
    })
    expect(states(file)).toEqual({ a: 'pass', b: 'fail' })
    expect(errorOf(file, 'b')).toBe('teardown broke')
    expect(log).toEqual(['b failed'])
  })
})

describe('running', () => {
  it('records failures without stopping the neighbors', async () => {
    const file = await run((m) => {
      m.test('throws', () => {
        throw new TypeError('boom')
      })
      m.test('rejects', async () => {
        throw new Error('async boom')
      })
      m.test('throws a string', () => {
        throw 'just a string'
      })
      m.test('passes', () => {})
    })
    expect(states(file)).toEqual({ throws: 'fail', rejects: 'fail', 'throws a string': 'fail', passes: 'pass' })
    expect(tests(file)[0]!.result?.errors?.[0]).toMatchObject({ name: 'TypeError', message: 'boom' })
    expect(errorOf(file, 'throws a string')).toBe('Unhandled value thrown: just a string')
    expect(file.result?.state).toBe('fail')
  })

  it('times out a test that never settles, with a real timer even when timers are fake', async () => {
    const file = await run(
      (m) => {
        m.test('hangs', async () => {
          m.vi.useFakeTimers()
          await new Promise(() => {})
        })
        m.test('own timeout', () => sleep(50), 10)
        m.test('fast', () => {})
      },
      { config: { testTimeout: 30 } },
    )
    const { vi } = await import('../src/index.ts')
    vi.useRealTimers()
    expect(states(file)).toEqual({ hangs: 'fail', 'own timeout': 'fail', fast: 'pass' })
    expect(errorOf(file, 'hangs')).toMatch(/^Test timed out in 30ms\./)
    expect(errorOf(file, 'own timeout')).toMatch(/^Test timed out in 10ms\./)
  })

  it('retries a failing test, and reports the last attempt', async () => {
    let attempts = 0
    const file = await run((m) => {
      m.test('flaky', { retry: 3 }, () => {
        attempts++
        if (attempts < 3) throw new Error(`attempt ${attempts}`)
      })
    })
    expect(attempts).toBe(3)
    expect(tests(file)[0]!.result).toMatchObject({ state: 'pass', retryCount: 2 })
    expect(tests(file)[0]!.result?.errors).toBeUndefined()
  })

  it('runs concurrent tests at once, up to maxConcurrency', async () => {
    let active = 0
    let peak = 0
    const body = async () => {
      peak = Math.max(peak, ++active)
      await sleep(20)
      active--
    }
    const file = await run(
      (m) => {
        m.describe.concurrent('parallel', () => {
          for (let i = 0; i < 5; i++) m.test(`t${i}`, body)
          m.test.sequential('alone', async () => {
            expect(active).toBe(0)
          })
        })
      },
      { config: { maxConcurrency: 3 } },
    )
    expect(peak).toBe(3)
    expect(Object.values(states(file)).every((s) => s === 'pass')).toBe(true)
  })

  it('test.fails passes when the body fails, and the other way round', async () => {
    const file = await run((m) => {
      m.test.fails('known bug', () => {
        throw new Error('still broken')
      })
      m.test.fails('fixed bug', () => {})
    })
    expect(states(file)).toEqual({ 'known bug': 'pass', 'fixed bug': 'fail' })
    expect(errorOf(file, 'fixed bug')).toBe('Expect test to fail')
  })

  it('context.skip() skips from inside, with a note', async () => {
    const file = await run((m) => {
      m.test('needs db', (ctx) => {
        ctx.skip(false)
        ctx.skip('no database')
      })
    })
    expect(tests(file)[0]!.result).toMatchObject({ state: 'skip', note: 'no database' })
  })

  it('sends every result change through onTaskUpdate', async () => {
    const updates: string[] = []
    const { VitestTestRunner, startTests, test } = await import('../src/index.ts')
    const runner = new VitestTestRunner({}, { importFile: async () => test('t', () => {}) })
    runner.onTaskUpdate = (packs) => void updates.push(...packs.map(([id, r]) => `${id}:${r?.state}`))
    const [file] = await startTests(['/virtual/a.test.ts'], runner, '/virtual')
    const id = file!.id
    expect(updates).toEqual([`${id}:run`, `${id}_0:run`, `${id}_0:pass`, `${id}:pass`])
  })
})

describe('fixtures', () => {
  it('reads the fixtures a test wants from its parameters', () => {
    expect(getUsedProps(({ db, user: u = 1 }: any) => [db, u])).toEqual(new Set(['db', 'user']))
    expect(getUsedProps(() => {})).toEqual(new Set())
    expect(() => getUsedProps((ctx: any) => ctx)).toThrow(/must use object destructuring/)
    expect(() => getUsedProps(({ a, ...rest }: any) => [a, rest])).toThrow(/Rest parameters/)
  })

  it('sets up only what a test uses, dependencies first, torn down in reverse', async () => {
    const log: string[] = []
    const file = await run((m) => {
      const it = m.test.extend({
        config: { url: 'db://test' },
        db: async ({ config }: any, use: any) => {
          log.push(`connect ${config.url}`)
          await use({ query: () => 42 })
          log.push('disconnect')
        },
        user: async ({ db }: any, use: any) => {
          log.push('create user')
          await use({ id: db.query() })
          log.push('delete user')
        },
      })
      it('uses user', ({ user }: any) => {
        log.push(`test sees user ${user.id}`)
      })
      it('uses nothing', () => void log.push('plain test'))
    })
    expect(states(file)).toEqual({ 'uses user': 'pass', 'uses nothing': 'pass' })
    expect(log).toEqual(['connect db://test', 'create user', 'test sees user 42', 'delete user', 'disconnect', 'plain test'])
  })

  it('auto fixtures, overrides in a second extend, and errors', async () => {
    const log: string[] = []
    const file = await run((m) => {
      const base = m.test.extend({
        name: 'base',
        audit: [async ({}: any, use: any) => {
          log.push('audit')
          await use(undefined)
        }, { auto: true }],
      })
      const child = base.extend({ name: 'child' })
      base('base', ({ name }: any) => void log.push(name))
      child('child', ({ name }: any) => void log.push(name))
      const broken = m.test.extend({ lazy: async () => {} })
      broken('never calls use', ({ lazy }: any) => lazy)
      const circular = m.test.extend({
        a: async ({ b }: any, use: any) => use(b),
        b: async ({ a }: any, use: any) => use(a),
      })
      circular('circular', ({ a }: any) => a)
    })
    // `broken` and `circular` extend `test`, not `base`: no audit for them.
    expect(log).toEqual(['audit', 'base', 'audit', 'child'])
    expect(errorOf(file, 'never calls use')).toBe('Fixture "lazy" returned without calling "use"')
    expect(errorOf(file, 'circular')).toBe('Circular fixture dependency detected: a <- b <- a')
  })
})

describe('expect inside the runner', () => {
  it('expect.assertions and hasAssertions are checked after the test', async () => {
    const file = await run((m) => {
      m.test('two of one', () => {
        m.expect.assertions(2)
        m.expect(1).toBe(1)
      })
      m.test('none', () => {
        m.expect.hasAssertions()
      })
      m.test('ok', () => {
        m.expect.assertions(1)
        m.expect(1).toBe(1)
      })
    })
    expect(errorOf(file, 'two of one')).toBe('expected number of assertions to be 2, but got 1')
    expect(errorOf(file, 'none')).toBe('expected any number of assertion, but got none')
    expect(states(file).ok).toBe('pass')
  })

  it('awaits assertions on promises the test forgot to await', async () => {
    const file = await run((m) => {
      m.test('forgot await', () => {
        m.expect(Promise.resolve(1)).resolves.toBe(2)
      })
    })
    expect(errorOf(file, 'forgot await')).toBe('expected 1 to be 2 // Object.is equality')
  })

  it('expect.soft records every failure and lets the test go on', async () => {
    let reachedEnd = false
    const file = await run((m) => {
      m.test('soft', () => {
        m.expect.soft(1).toBe(2)
        m.expect.soft('a').toBe('b')
        reachedEnd = true
      })
    })
    expect(reachedEnd).toBe(true)
    expect(tests(file)[0]!.result?.errors?.map((e) => e.message)).toEqual([
      'expected 1 to be 2 // Object.is equality',
      "expected 'a' to be 'b' // Object.is equality",
    ])
  })

  it('a concurrent test gets its own expect on the context', async () => {
    const file = await run((m) => {
      m.test.concurrent('a', async ({ expect, task }) => {
        await sleep(5)
        expect(expect.getState().currentTestName).toBe(task.name)
      })
      m.test.concurrent('b', ({ expect, task }) => {
        expect(expect.getState().currentTestName).toBe(task.name)
      })
    })
    expect(states(file)).toEqual({ a: 'pass', b: 'pass' })
  })
})
