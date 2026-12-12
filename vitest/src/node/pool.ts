/**
 * The pool: test files run in parallel, each in its own worker thread.
 *
 * At most `maxWorkers` threads at once (by default, the number of CPUs
 * minus one). When a file is done its thread exits and the next file takes
 * a new one. The main thread never imports a test file: it only receives
 * messages, which it hands to the caller as they arrive.
 */
import { availableParallelism } from 'node:os'
import { Worker } from 'node:worker_threads'
import type { File, RunnerConfig, TaskResultPack } from '../runner/types.ts'
import type { UpdateMode, SnapshotResult } from '../snapshot/state.ts'
import type { SerializedError } from '../utils/error.ts'

export interface WorkerData {
  file: string
  root: string
  config: RunnerConfig
  updateSnapshot: UpdateMode
  colors: boolean
}

export type WorkerMessage =
  | { type: 'collected'; files: File[] }
  | { type: 'update'; packs: TaskResultPack[] }
  | { type: 'done'; snapshots: SnapshotResult[]; edges: [string, string][]; errors: SerializedError[] }

export interface PoolOptions extends Omit<WorkerData, 'file'> {
  maxWorkers?: number
}

export interface PoolEvents {
  onCollected(files: File[]): void
  onTaskUpdate(packs: TaskResultPack[]): void
  onFileDone(file: string, done: Extract<WorkerMessage, { type: 'done' }>): void
}

const workerUrl = new URL('./worker.ts', import.meta.url)

function runInWorker(file: string, options: PoolOptions, events: PoolEvents): Promise<void> {
  const { maxWorkers: _, ...shared } = options
  return new Promise((resolve) => {
    const worker = new Worker(workerUrl, { workerData: { ...shared, file } satisfies WorkerData })
    let done = false
    worker.on('message', (message: WorkerMessage) => {
      if (message.type === 'collected') events.onCollected(message.files)
      else if (message.type === 'update') events.onTaskUpdate(message.packs)
      else {
        done = true
        events.onFileDone(file, message)
      }
    })
    // A worker that dies without saying it is done (a crash, process.exit) fails its file.
    const fail = (error: unknown) => {
      if (done) return
      done = true
      const message = error instanceof Error ? error.message : `Worker exited unexpectedly with code ${error}`
      events.onFileDone(file, { type: 'done', snapshots: [], edges: [], errors: [{ name: 'Error', message: `[${file}] ${message}` }] })
    }
    worker.on('error', fail)
    worker.on('exit', (code) => {
      fail(code)
      resolve()
    })
  })
}

export async function runFilesInPool(files: string[], options: PoolOptions, events: PoolEvents): Promise<void> {
  const queue = [...files]
  const maxWorkers = Math.max(1, Math.min(options.maxWorkers ?? availableParallelism() - 1, files.length))
  const next = async (): Promise<void> => {
    const file = queue.shift()
    if (file === undefined) return
    await runInWorker(file, options, events)
    await next()
  }
  await Promise.all(Array.from({ length: maxWorkers }, next))
}
