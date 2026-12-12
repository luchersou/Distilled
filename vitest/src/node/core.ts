/**
 * The Vitest instance in the main thread: find the test files, run them in
 * the pool, keep the state, tell the reporter, and in watch mode, run again
 * what a change affects.
 *
 *   startVitest({ root })
 *     └─ find files ─► pool: one worker per file ──messages──► state ──► reporter
 *                                         │ (module edges)
 *                                         ▼
 *        watch: file changed ─► module graph ─► affected test files ─► pool again
 */
import { existsSync, readdirSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { createFileTask } from '../runner/collect.ts'
import type { File, RunnerConfig } from '../runner/types.ts'
import { defaultRunnerConfig } from '../runtime/test-runner.ts'
import { setColors } from '../utils/colors.ts'
import { getSafeTimers } from '../utils/safe-timers.ts'
import { runFilesInPool } from './pool.ts'
import { DefaultReporter } from './reporter.ts'
import { StateManager } from './state.ts'
import { ModuleGraph, watchFiles } from './watcher.ts'

export interface VitestOptions {
  root: string
  /** Which files are test files. */
  include?: RegExp
  /** CLI filters: only files whose path contains one of these. */
  filters?: string[]
  /** `-t`: only tests whose full name matches. */
  testNamePattern?: RegExp | string
  /** `-u`: rewrite snapshots that do not match, remove obsolete ones. */
  update?: boolean
  /** In CI, missing snapshots are failures, not written. */
  ci?: boolean
  watch?: boolean
  maxWorkers?: number
  colors?: boolean
  config?: Partial<RunnerConfig>
  write?: (text: string) => void
}

const DEFAULT_INCLUDE = /\.(test|spec)\.[cm]?[jt]sx?$/
const SKIP_DIRS = new Set(['node_modules', '.git', '__snapshots__', 'dist'])

export class Vitest {
  readonly options: VitestOptions
  readonly root: string
  readonly state = new StateManager()
  readonly graph = new ModuleGraph()
  readonly reporter: DefaultReporter
  private closeWatcher: (() => void) | undefined
  private running: Promise<unknown> = Promise.resolve()
  private runListeners: ((files: File[]) => void)[] = []

  constructor(options: VitestOptions) {
    this.options = options
    this.root = resolve(options.root)
    if (options.colors !== undefined) setColors(options.colors)
    this.reporter = new DefaultReporter({ root: this.root, ...(options.write ? { write: options.write } : {}) })
  }

  isTestFile(path: string): boolean {
    return (this.options.include ?? DEFAULT_INCLUDE).test(path)
  }

  /** A recursive walk of the root; Vitest uses tinyglobby with `include`/`exclude` globs. */
  globTestFiles(): string[] {
    const files: string[] = []
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          if (!SKIP_DIRS.has(entry.name) && !entry.name.startsWith('.')) walk(join(dir, entry.name))
        } else if (this.isTestFile(entry.name)) files.push(join(dir, entry.name))
      }
    }
    walk(this.root)
    const filters = this.options.filters ?? []
    const rel = (file: string) => relative(this.root, file).replace(/\\/g, '/')
    return files.filter((file) => filters.length === 0 || filters.some((f) => rel(file).includes(f))).sort()
  }

  /** Runs these files in the pool and reports them. */
  async runFiles(paths: string[]): Promise<File[]> {
    const { performanceNow } = getSafeTimers()
    const start = performanceNow()
    const pattern = this.options.testNamePattern
    const config: RunnerConfig = {
      ...defaultRunnerConfig,
      ...this.options.config,
      ...(pattern !== undefined ? { testNamePattern: typeof pattern === 'string' ? new RegExp(pattern) : pattern } : {}),
    }
    this.state.clearFiles(paths)
    await runFilesInPool(
      paths,
      {
        root: this.root,
        config,
        updateSnapshot: this.options.update ? 'all' : this.options.ci ? 'none' : 'new',
        colors: this.options.colors ?? false,
        ...(this.options.maxWorkers !== undefined ? { maxWorkers: this.options.maxWorkers } : {}),
      },
      {
        onCollected: (files) => this.state.collectFiles(files),
        onTaskUpdate: (packs) => this.state.updateTasks(packs),
        onFileDone: (path, done) => {
          this.state.snapshots.push(...done.snapshots)
          this.graph.record(done.edges)
          let file = this.state.filesMap.get(path)
          if (!file) {
            // The worker died before it could even collect: the file fails as a whole.
            file = createFileTask(path, this.root)
            file.result = { state: 'fail', errors: done.errors }
            this.state.collectFiles([file])
          } else this.state.errors.push(...done.errors)
          this.reporter.onFileFinished(file)
        },
      },
    )
    const files = this.state.getFiles(paths)
    this.reporter.onFinished(this.state, files, performanceNow() - start)
    return files
  }

  /** True when every test passed and no error happened outside tests. */
  hasFailed(files: File[] = this.state.getFiles()): boolean {
    return this.state.errors.length > 0 || files.some((f) => f.result?.state === 'fail')
  }

  async start(): Promise<File[]> {
    const files = await this.runFiles(this.globTestFiles())
    if (this.options.watch) {
      this.closeWatcher = watchFiles(this.root, (paths) => {
        this.running = this.running.then(() => this.onFilesChanged(paths))
      })
      this.reporter.onWatcherStart()
    }
    return files
  }

  private async onFilesChanged(paths: string[]): Promise<void> {
    const testFiles = this.globTestFiles()
    const toRun = new Set<string>()
    for (const path of paths) {
      if (this.isTestFile(path) && existsSync(path)) toRun.add(path)
      else for (const test of this.graph.getAffectedTests(path, testFiles)) toRun.add(test)
    }
    if (toRun.size === 0) return
    this.reporter.onWatcherRerun([...toRun], paths[0]!)
    const files = await this.runFiles([...toRun].sort())
    this.reporter.onWatcherStart()
    for (const listener of this.runListeners.splice(0)) listener(files)
  }

  /** Resolves with the files of the next rerun in watch mode, once reported (for scripts driving it). */
  waitForNextRun(): Promise<File[]> {
    return new Promise((resolve) => this.runListeners.push(resolve))
  }

  async close(): Promise<void> {
    this.closeWatcher?.()
    await this.running
  }
}

export async function startVitest(options: VitestOptions): Promise<Vitest> {
  const vitest = new Vitest(options)
  await vitest.start()
  return vitest
}
