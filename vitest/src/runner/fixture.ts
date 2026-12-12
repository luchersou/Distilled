/**
 * Fixtures: `test.extend({ ... })`, set up only for the tests that ask.
 *
 *   const it = test.extend({
 *     db: async ({}, use) => {
 *       const db = await connect()
 *       await use(db)        // the test runs here
 *       await db.close()     // teardown, after the test
 *     },
 *   })
 *   it('reads', ({ db }) => { ... })
 *
 * How does the runner know that the test wants `db`? It reads the test's
 * source: `fn.toString()`, and the names destructured in its first
 * parameter. A test that does not name `db` never connects. Fixtures may
 * depend on other fixtures in the same way. `use` is the pivot: the fixture
 * function is paused inside `await use(value)` while the test runs, and
 * resumes for its teardown when the runner resolves that promise.
 */
import type { TestContext } from './types.ts'

type FixtureFn = (context: TestContext, use: (value: unknown) => Promise<void>) => Promise<void>

export interface FixtureItem {
  name: string
  value: unknown
  /** Set up for every test, even one that does not name it. */
  auto: boolean
  /** The fixtures its own function destructures. */
  deps: Set<string>
}

export type Fixtures = Map<string, FixtureItem>

/** `test.extend(defs)`: the parent's fixtures plus these; a name defined again overrides. */
export function mergeFixtures(parent: Fixtures | undefined, defs: Record<string, unknown>): Fixtures {
  const fixtures: Fixtures = new Map(parent)
  for (const [name, def] of Object.entries(defs)) {
    // `[value, { auto: true }]` declares options; anything else is the value or the function.
    const withOptions = Array.isArray(def) && def.length === 2 && typeof def[1] === 'object' && def[1] !== null && 'auto' in def[1]
    const value = withOptions ? def[0] : def
    const auto = withOptions ? Boolean((def[1] as { auto?: boolean }).auto) : false
    fixtures.set(name, { name, value, auto, deps: typeof value === 'function' ? getUsedProps(value) : new Set() })
  }
  return fixtures
}

/** Splits `a, { b, c }, [d]` at the commas that are not nested. */
function splitByComma(s: string): string[] {
  const result: string[] = []
  const stack: string[] = []
  let start = 0
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '{' || s[i] === '[') stack.push(s[i] === '{' ? '}' : ']')
    else if (s[i] === stack.at(-1)) stack.pop()
    else if (stack.length === 0 && s[i] === ',') {
      result.push(s.slice(start, i).trim())
      start = i + 1
    }
  }
  result.push(s.slice(start).trim())
  return result.filter(Boolean)
}

/** The names destructured in the first parameter: `({ db, user: u = 1 }) => ...` gives db and user. */
export function getUsedProps(fn: Function): Set<string> {
  const source = fn.toString().replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '')
  const match = source.match(/^[^(]*\(([^)]*)/)
  const first = match ? splitByComma(match[1]!)[0] : undefined
  if (!first) return new Set()
  if (!(first.startsWith('{') && first.endsWith('}')))
    throw new Error(`The first argument inside a fixture must use object destructuring pattern, e.g. ({ task } => {}). Instead, received "${first}".`)
  const props = splitByComma(first.slice(1, -1)).map((prop) => prop.replace(/[:=][\s\S]*/, '').trim())
  if (props.some((p) => p.startsWith('...'))) throw new Error(`Rest parameters are not supported in fixtures, received "${props.at(-1)}".`)
  return new Set(props)
}

const cleanups = new WeakMap<object, Array<() => Promise<void>>>()

/** Tears down the fixtures of one test, the last set up first. */
export async function callFixtureCleanup(context: object): Promise<void> {
  const list = cleanups.get(context) ?? []
  cleanups.delete(context)
  for (const cleanup of list.reverse()) await cleanup()
}

/** Wraps a test body so that, before it runs, the fixtures it uses are on its context. */
export function withFixtures(fn: Function, fixtures: Fixtures | undefined): (context: TestContext) => unknown {
  if (!fixtures || fixtures.size === 0) return (context) => fn(context)
  const used = getUsedProps(fn)
  return async (context) => {
    const ordered: FixtureItem[] = []
    // Depth first: a fixture comes after the fixtures it depends on.
    const visit = (name: string, path: string[]) => {
      const fixture = fixtures.get(name)
      if (!fixture || ordered.includes(fixture)) return
      if (path.includes(name)) throw new Error(`Circular fixture dependency detected: ${[...path, name].join(' <- ')}`)
      for (const dep of fixture.deps) visit(dep, [...path, name])
      ordered.push(fixture)
    }
    for (const fixture of fixtures.values()) if (fixture.auto) visit(fixture.name, [])
    for (const name of used) visit(name, [])

    for (const fixture of ordered) {
      if (typeof fixture.value !== 'function') {
        context[fixture.name] = fixture.value
        continue
      }
      context[fixture.name] = await setupFixture(fixture, context)
    }
    return fn(context)
  }
}

/** Runs a fixture function until it calls `use(value)`; its teardown waits in `cleanups`. */
function setupFixture(fixture: FixtureItem, context: TestContext): Promise<unknown> {
  return new Promise((resolveValue, reject) => {
    let finishTest!: () => void
    const testFinished = new Promise<void>((resolve) => (finishTest = resolve))
    let used = false
    const done = (fixture.value as FixtureFn)(context, async (value) => {
      used = true
      // From here on, the fixture is set up: it has a teardown to run.
      const list = cleanups.get(context) ?? []
      cleanups.set(context, list)
      list.push(async () => {
        finishTest()
        await done
      })
      resolveValue(value)
      await testFinished
    })
    done.then(() => {
      if (!used) reject(new Error(`Fixture "${fixture.name}" returned without calling "use"`))
    }, reject)
  })
}
