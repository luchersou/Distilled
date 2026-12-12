/**
 * Vitest's ideas, one at a time: run with `npm run example`.
 *
 * The small project in examples/project (a shopping cart and its tests,
 * which import from 'vitest' as usual) is copied to a temporary folder and
 * run by the model.
 *
 * 1. The run: one worker per test file, a failing test with its diff and
 *    the line it failed on.
 * 2. Snapshots: the .snap file written, and the test file rewritten in
 *    place by toMatchInlineSnapshot.
 * 3. The task tree the runner collected, as the main thread received it.
 * 4. Watch mode: the module graph learned from the workers; a fix to the
 *    cart reruns only the cart's tests; a change to money.ts reruns both.
 */
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { Vitest } from '../src/node/core.ts'
import type { Task } from '../src/runner/types.ts'

const section = (title: string) => console.log(`\n── ${title} ${'─'.repeat(Math.max(0, 68 - title.length))}\n`)

const root = mkdtempSync(join(tmpdir(), 'vitest-model-example-'))
cpSync(new URL('./project', import.meta.url), root, { recursive: true })
const path = (file: string) => join(root, file)
const colors = process.stdout.isTTY === true

section('1. One run: a worker per file, a failure with its diff')
const vitest = new Vitest({ root, watch: true, colors })
await vitest.start()

section('2. Snapshots, written on the first run')
console.log('test/__snapshots__/cart.test.ts.snap:\n')
console.log(readFileSync(path('test/__snapshots__/cart.test.ts.snap'), 'utf8'))
console.log('test/cart.test.ts, rewritten by toMatchInlineSnapshot():\n')
const source = readFileSync(path('test/cart.test.ts'), 'utf8').split('\n')
const at = source.findIndex((line) => line.includes('toMatchInlineSnapshot'))
console.log(source.slice(at - 1, at + 7).join('\n'))

section('3. The task tree, as the main thread received it')
const icon = (task: Task) => ({ pass: '✓', fail: '×', skip: '↓', todo: '·', run: '…' })[task.result?.state ?? 'run']
const printTree = (task: Task, depth = 0): void => {
  const label = task.type === 'suite' && task.file === task ? relative(root, task.file.filepath).replace(/\\/g, '/') : task.name
  console.log(`${'  '.repeat(depth)}${icon(task)} ${task.type.padEnd(5)} ${label}  ${`[id ${task.id}]`}`)
  if (task.type === 'suite') for (const child of task.tasks) printTree(child, depth + 1)
}
for (const file of vitest.state.getFiles(vitest.globTestFiles())) printTree(file)

section('4. Watch mode: the module graph decides what runs again')
const rel = (file: string) => relative(root, file).replace(/\\/g, '/')
for (const module of ['src/money.ts', 'src/cart.ts'])
  console.log(`${module} is imported by: ${vitest.graph.getImporters(path(module)).map(rel).sort().join(', ')}`)

console.log('\nFixing the discount in src/cart.ts...')
let next = vitest.waitForNextRun()
writeFileSync(
  path('src/cart.ts'),
  readFileSync(path('src/cart.ts'), 'utf8')
    .replace(/ +\/\/ A bug on purpose.*\n/, '')
    .replace('return subtotal - this.discount', 'return Math.round((subtotal * (100 - this.discount)) / 100)'),
)
await next

console.log('\nChanging src/money.ts, which both test files depend on...')
next = vitest.waitForNextRun()
writeFileSync(path('src/money.ts'), readFileSync(path('src/money.ts'), 'utf8').replace('toFixed(2)', 'toFixed(2) /* still two decimals */'))
await next

await vitest.close()
rmSync(root, { recursive: true, force: true })
