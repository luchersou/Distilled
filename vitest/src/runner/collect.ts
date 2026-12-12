/**
 * Collection: from a file path to a tree of tasks, before anything runs.
 *
 *   1. reset the collector, then let the runner import the file: its
 *      top-level `describe`/`test` calls record entries
 *   2. collect the root collector: run the `describe` callbacks, depth first
 *   3. give every task an id, then settle the modes: `.only` and `-t` decide
 *      what runs and what is skipped
 *
 * An error while importing (a syntax error, a throw at the top level) fails
 * the file itself: it has no tests to run.
 */
import { processError } from '../utils/error.ts'
import { getSafeTimers } from '../utils/safe-timers.ts'
import { getHooks, setHooks } from './map.ts'
import { clearCollectorContext } from './suite.ts'
import type { File, Suite, Task, VitestRunner } from './types.ts'

/** A short stable id for a file, from its path relative to the project. */
export function generateHash(text: string): string {
  let hash = 0
  for (let i = 0; i < text.length; i++) hash = (Math.imul(hash, 31) + text.charCodeAt(i)) | 0
  return (hash >>> 0).toString(36)
}

export function createFileTask(filepath: string, root: string): File {
  const name = filepath.startsWith(root) ? filepath.slice(root.length).replace(/^[\\/]/, '').replace(/\\/g, '/') : filepath
  const file = { id: generateHash(name), type: 'suite', name, mode: 'run', tasks: [], filepath } as unknown as File
  file.file = file
  return file
}

export function getTaskFullName(task: Task): string {
  return task.suite && task.suite.type === 'suite' && task.suite !== task.file ? `${getTaskFullName(task.suite)} ${task.name}` : task.name
}

/** The names from the file down to the task, joined as the reporter shows them: `cart > discounts > applies 10%`. */
export function getNames(task: Task): string[] {
  const names: string[] = []
  for (let t: Task | undefined = task; t && t !== t.file; t = t.suite) names.unshift(t.name)
  return names
}

function setIds(suite: Suite): void {
  suite.tasks.forEach((task, index) => {
    task.id = `${suite.id}_${index}`
    if (task.type === 'suite') setIds(task)
  })
}

export function someTasksAreOnly(suite: Suite): boolean {
  return suite.tasks.some((t) => t.mode === 'only' || (t.type === 'suite' && someTasksAreOnly(t)))
}

function skipAllTasks(suite: Suite, mode: 'skip' | 'todo'): void {
  for (const t of suite.tasks) {
    if (t.mode === 'run' || t.mode === 'only') t.mode = mode
    if (t.type === 'suite') skipAllTasks(t, mode)
  }
}

/**
 * `.only` anywhere in the file turns every task that is not on the path to
 * an `only` (or inside an `only` suite) into `skip`. Then `-t` skips the
 * tests whose full name does not match. A suite with nothing left to run is
 * skipped too, so its `beforeAll` never runs.
 */
export function interpretTaskModes(suite: Suite, namePattern: RegExp | undefined, onlyMode: boolean, parentIsOnly = false): void {
  const suiteIsOnly = parentIsOnly || suite.mode === 'only'
  for (const t of suite.tasks) {
    const includeTask = suiteIsOnly || t.mode === 'only'
    if (onlyMode) {
      if (t.type === 'suite' && (includeTask || someTasksAreOnly(t))) {
        if (t.mode === 'only') t.mode = 'run'
      } else if (t.mode === 'run' && !includeTask) t.mode = 'skip'
      else if (t.mode === 'only') t.mode = 'run'
    }
    if (t.type === 'test') {
      if (namePattern && !namePattern.test(getTaskFullName(t))) t.mode = 'skip'
    } else if (t.mode === 'skip' || t.mode === 'todo') skipAllTasks(t, t.mode)
    else interpretTaskModes(t, namePattern, onlyMode, includeTask)
  }
  if (suite.mode === 'run' && suite.tasks.length > 0 && suite.tasks.every((t) => t.mode !== 'run')) suite.mode = 'skip'
}

export async function collectTests(paths: string[], runner: VitestRunner, root: string): Promise<File[]> {
  const files: File[] = []
  const { performanceNow } = getSafeTimers()
  for (const filepath of paths) {
    const file = createFileTask(filepath, root)
    const start = performanceNow()
    const defaultSuite = clearCollectorContext(runner)
    try {
      await runner.importFile(filepath)
      const collected = await defaultSuite.collect(file)
      // The root collector's tasks and hooks become the file's.
      for (const task of collected.tasks) task.suite = file
      file.tasks = collected.tasks
      setHooks(file, getHooks(collected))
    } catch (error) {
      file.result = { state: 'fail', errors: [processError(error)] }
    }
    file.collectDuration = performanceNow() - start
    setIds(file)
    interpretTaskModes(file, runner.config.testNamePattern, someTasksAreOnly(file))
    files.push(file)
  }
  return files
}
