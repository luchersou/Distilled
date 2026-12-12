/**
 * Two ways to drive the model from these tests (which run on the real Vitest):
 *
 *   run(m => { m.test(...) })   a "file" defined in memory, collected and run
 *                               in this thread by the model's runner core
 *   project({ files })          real files in a temporary folder, run by the
 *                               model's CLI side: worker pool, reporter, watch
 */
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import * as model from '../src/index.ts'
import { getNames } from '../src/runner/collect.ts'
import type { File, RunnerConfig, Task, Test } from '../src/runner/types.ts'
import type { UpdateMode } from '../src/snapshot/state.ts'
import { Vitest, type VitestOptions } from '../src/node/core.ts'
import { setColors } from '../src/utils/colors.ts'

export type Model = typeof model

// Diffs and messages are compared as plain text.
setColors(false)

export async function run(
  define: (m: Model) => unknown,
  options: { config?: Partial<RunnerConfig>; updateSnapshot?: UpdateMode; filepath?: string } = {},
): Promise<File> {
  const filepath = options.filepath ?? join(tmpdir(), 'memory.test.ts')
  const runner = new model.VitestTestRunner(options.config, { importFile: async () => define(model), updateSnapshot: options.updateSnapshot ?? 'none' })
  const [file] = await model.startTests([filepath], runner, dirname(filepath))
  return file!
}

export function tests(task: Task): Test[] {
  return task.type === 'test' ? [task] : task.tasks.flatMap(tests)
}

/** `{ 'suite > test': 'pass', ... }` */
export function states(file: File): Record<string, string | undefined> {
  return Object.fromEntries(tests(file).map((t) => [getNames(t).join(' > '), t.result?.state]))
}

/** The first error message of the test with this full name. */
export function errorOf(file: File, name: string): string | undefined {
  return tests(file).find((t) => getNames(t).join(' > ') === name)?.result?.errors?.[0]?.message
}

export interface Project {
  root: string
  read(path: string): string
  write(path: string, content: string): void
  vitest(options?: Partial<VitestOptions>): { vitest: Vitest; output: () => string }
}

/** A temporary project. Test files import from 'vitest', which the worker maps to the model. */
export function project(files: Record<string, string>): Project {
  const root = mkdtempSync(join(tmpdir(), 'vitest-model-'))
  const write = (path: string, content: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), content)
  }
  for (const [path, content] of Object.entries(files)) write(path, content)
  return {
    root,
    read: (path) => readFileSync(join(root, path), 'utf8'),
    write,
    vitest(options = {}) {
      let text = ''
      const vitest = new Vitest({ root, colors: false, maxWorkers: 2, write: (t) => void (text += t), ...options })
      return { vitest, output: () => text }
    },
  }
}
