/**
 * The default reporter: a line per file as it finishes, then the failures
 * in detail, then the summary.
 *
 *    ✓ test/math.test.ts (3 tests) 2ms
 *    ❯ test/cart.test.ts (4 tests | 1 failed) 5ms
 *      × cart > applies the discount 3ms
 *        → expected 90 to be 80 // Object.is equality
 *
 *   ⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯
 *    FAIL  test/cart.test.ts > cart > applies the discount
 *   AssertionError: expected 90 to be 80 // Object.is equality
 *   (the diff, and the line of the test that failed, with a caret)
 *
 *    Test Files  1 failed | 1 passed (2)
 *         Tests  1 failed | 6 passed (7)
 */
import { existsSync, readFileSync } from 'node:fs'
import { relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { getNames } from '../runner/collect.ts'
import type { File, Task, Test } from '../runner/types.ts'
import { c } from '../utils/colors.ts'
import type { SerializedError } from '../utils/error.ts'
import type { StateManager } from './state.ts'

const F_RIGHT = '→'
const F_POINTER = '❯'
const LINE = '⎯'

function getTests(task: Task): Test[] {
  return task.type === 'test' ? [task] : task.tasks.flatMap(getTests)
}

function getSuites(task: Task): Task[] {
  return task.type === 'suite' ? [task, ...task.tasks.flatMap(getSuites)] : []
}

const duration = (ms: number | undefined) => (ms === undefined ? '' : c.dim(` ${Math.round(ms)}ms`))

function divider(title: string, color: (s: string) => string): string {
  const side = LINE.repeat(7)
  return color(`${side} ${title} ${side}`)
}

/** `- 80` etc.; a count with a label, skipping zeros: `1 failed | 6 passed (7)`. */
function counts(parts: [number, string, (s: string) => string][], total: number): string {
  const shown = parts.filter(([n]) => n > 0).map(([n, label, color]) => color(`${n} ${label}`))
  return `${shown.join(c.dim(' | '))} ${c.gray(`(${total})`)}`
}

export interface ReporterOptions {
  root: string
  write?: (text: string) => void
}

export class DefaultReporter {
  private root: string
  private write: (text: string) => void

  constructor(options: ReporterOptions) {
    this.root = options.root
    this.write = options.write ?? ((text) => process.stdout.write(text))
  }

  private log(text = ''): void {
    this.write(`${text}\n`)
  }

  private rel(path: string): string {
    return relative(this.root, path).replace(/\\/g, '/')
  }

  onWatcherRerun(files: string[], trigger: string): void {
    this.log()
    this.log(`${c.bgCyan(c.bold(' RERUN '))} ${c.cyan(this.rel(trigger))} ${c.dim(`(${files.length} test file${files.length === 1 ? '' : 's'})`)}`)
    this.log()
  }

  onWatcherStart(): void {
    this.log()
    this.log(c.dim('Waiting for file changes...'))
  }

  onFileFinished(file: File): void {
    const tests = getTests(file)
    const failed = tests.filter((t) => t.result?.state === 'fail')
    const skipped = tests.filter((t) => t.mode === 'skip' || t.mode === 'todo')
    const fileFailed = file.result?.state === 'fail'
    const icon = fileFailed ? c.red(F_POINTER) : file.mode === 'skip' ? c.yellow('↓') : c.green('✓')
    const details = [`${tests.length} test${tests.length === 1 ? '' : 's'}`]
    if (failed.length) details.push(c.red(`${failed.length} failed`))
    if (skipped.length) details.push(c.yellow(`${skipped.length} skipped`))
    this.log(` ${icon} ${this.rel(file.filepath)} ${c.dim(`(${details.join(c.dim(' | '))}${c.dim(')')}`)}${duration(file.result?.duration)}`)
    for (const test of failed) {
      this.log(`   ${c.red('×')} ${getNames(test).join(c.dim(' > '))}${duration(test.result?.duration)}`)
      const first = test.result?.errors?.[0]
      if (first) this.log(`     ${c.red(`${F_RIGHT} ${first.message.split('\n')[0]}`)}`)
    }
  }

  /** The line of the test file where the error happened, with two lines around it and a caret. */
  private codeFrame(error: SerializedError): string | undefined {
    for (const frame of error.stack?.split('\n').slice(1) ?? []) {
      const match = frame.match(/\(?((?:file:\/\/)?[^()\s]+):(\d+):(\d+)\)?$/)
      if (!match) continue
      const path = match[1]!.startsWith('file://') ? fileURLToPath(match[1]!) : match[1]!
      const rel = relative(this.root, path)
      if (rel.startsWith('..') || rel.includes('node_modules') || !existsSync(path)) continue
      const line = Number(match[2])
      const column = Number(match[3])
      const lines = readFileSync(path, 'utf8').split(/\r?\n/)
      const out = [` ${c.cyan(F_POINTER)} ${c.cyan(`${rel.replace(/\\/g, '/')}:${line}:${column}`)}`]
      for (let n = Math.max(1, line - 2); n <= Math.min(lines.length, line + 2); n++) {
        out.push(c.gray(`    ${String(n).padStart(3)}| `) + lines[n - 1])
        if (n === line) out.push(`${c.gray('       | ')}${' '.repeat(column - 1)}${c.red('^')}`)
      }
      return out.join('\n')
    }
    return undefined
  }

  private printError(error: SerializedError): void {
    this.log(c.red(`${c.bold(error.name)}: ${error.message}`))
    if (error.diff) this.log(`\n${error.diff}`)
    const frame = this.codeFrame(error)
    if (frame) this.log(`\n${frame}`)
    this.log()
  }

  onFinished(state: StateManager, files: File[], durationMs: number): void {
    const tests = files.flatMap(getTests)
    const failedTests = tests.filter((t) => t.result?.state === 'fail')
    // Suites fail on their own when a hook or the import fails.
    const failedSuites = files.flatMap(getSuites).filter((s) => s.result?.state === 'fail' && s.result.errors?.length)
    const errorCount = failedTests.length + failedSuites.length + state.errors.length
    let index = 0
    const section = (title: string, tasks: Task[]) => {
      if (tasks.length === 0) return
      this.log()
      this.log(divider(`${title} ${tasks.length}`, (s) => c.red(c.bold(s))))
      for (const task of tasks) {
        for (const error of task.result?.errors ?? []) {
          this.log()
          const name = task.file === task ? this.rel(task.file.filepath) : `${this.rel(task.file.filepath)} > ${getNames(task).join(' > ')}`
          this.log(`${c.bgRed(c.bold(' FAIL '))} ${name}`)
          this.printError(error)
          this.log(c.red(c.dim(`${LINE.repeat(40)}[${++index}/${errorCount}]${LINE}`)))
        }
      }
    }
    section('Failed Suites', failedSuites)
    section('Failed Tests', failedTests)
    if (state.errors.length > 0) {
      this.log()
      this.log(divider(`Unhandled Errors ${state.errors.length}`, (s) => c.red(c.bold(s))))
      for (const error of state.errors) this.printError(error)
    }

    const failedFiles = files.filter((f) => f.result?.state === 'fail').length
    const skippedFiles = files.filter((f) => f.mode === 'skip').length
    const passedTests = tests.filter((t) => t.result?.state === 'pass').length
    const skippedTests = tests.filter((t) => t.result?.state === 'skip').length
    const todoTests = tests.filter((t) => t.result?.state === 'todo').length
    const snap = state.snapshots.reduce(
      (sum, s) => ({ added: sum.added + s.added, updated: sum.updated + s.updated, failed: sum.failed + s.unmatched, obsolete: sum.obsolete + s.unchecked }),
      { added: 0, updated: 0, failed: 0, obsolete: 0 },
    )
    const pad = (label: string) => c.dim(label.padStart(11))
    this.log()
    this.log(`${pad('Test Files')}  ${counts([[failedFiles, 'failed', c.red], [files.length - failedFiles - skippedFiles, 'passed', c.green], [skippedFiles, 'skipped', c.yellow]], files.length)}`)
    this.log(`${pad('Tests')}  ${counts([[failedTests.length, 'failed', c.red], [passedTests, 'passed', c.green], [skippedTests, 'skipped', c.yellow], [todoTests, 'todo', c.gray]], tests.length)}`)
    if (snap.added || snap.updated || snap.failed || snap.obsolete) {
      const parts = [
        snap.failed ? c.red(`${snap.failed} failed`) : '',
        snap.added ? c.green(`${snap.added} written`) : '',
        snap.updated ? c.green(`${snap.updated} updated`) : '',
        snap.obsolete ? c.yellow(`${snap.obsolete} obsolete`) : '',
      ].filter(Boolean)
      this.log(`${pad('Snapshots')}  ${parts.join(c.dim(' | '))}`)
    }
    if (state.errors.length) this.log(`${pad('Errors')}  ${c.red(`${state.errors.length} error${state.errors.length === 1 ? '' : 's'}`)}`)
    this.log(`${pad('Duration')}  ${Math.round(durationMs)}ms`)
  }
}
