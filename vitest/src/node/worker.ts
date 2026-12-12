/**
 * One worker thread, one test file (Vitest's `pool: 'threads'` with `isolate`).
 *
 * A fresh thread has a fresh module cache: the file and everything it
 * imports are loaded again, so no state leaks from one file to the next,
 * and a file changed on disk is read again on the next run.
 *
 * Before the test file is imported, a resolve hook is installed. It does
 * two things for every `import` the file makes, directly or not:
 *   - `vitest` resolves to this model's src/index.ts, so test files are
 *     written exactly as they would be for the real thing
 *   - the edge (imported module, importer) is recorded: the module graph
 *     that watch mode uses to find the tests a change affects
 * (Vitest gets both from Vite: an alias, and Vite's module graph.)
 *
 * Everything it learns goes to the main thread as messages.
 */
import { registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'
import { parentPort, workerData } from 'node:worker_threads'
import { startTests, VitestTestRunner } from '../index.ts'
import { setColors } from '../utils/colors.ts'
import { processError } from '../utils/error.ts'
import { nextMacrotask } from '../utils/safe-timers.ts'
import type { WorkerData, WorkerMessage } from './pool.ts'

const data = workerData as WorkerData
setColors(data.colors)
const send = (message: WorkerMessage) => parentPort!.postMessage(message)
const indexUrl = new URL('../index.ts', import.meta.url).href

const edges: [module: string, importer: string][] = []
registerHooks({
  resolve(specifier, context, nextResolve) {
    const resolved = specifier === 'vitest' ? { url: indexUrl, shortCircuit: true } : nextResolve(specifier, context)
    const { parentURL } = context
    if (parentURL?.startsWith('file:') && resolved.url.startsWith('file:') && !resolved.url.includes('/node_modules/'))
      edges.push([fileURLToPath(resolved.url), fileURLToPath(parentURL)])
    return resolved
  },
})

// An error thrown outside any test (a timer firing after its test ended) is
// still an error: it is reported, and the run fails.
const unhandled: ReturnType<typeof processError>[] = []
process.on('unhandledRejection', (error) => void unhandled.push(processError(error)))
process.on('uncaughtException', (error) => void unhandled.push(processError(error)))

const runner = new VitestTestRunner(data.config, { updateSnapshot: data.updateSnapshot })
runner.onCollected = (files) => send({ type: 'collected', files })
runner.onTaskUpdate = (packs) => send({ type: 'update', packs })

await startTests([data.file], runner, data.root)
// A promise rejected and never handled is reported only once the microtasks are
// done: give it a turn of the event loop to show up before saying we are done.
await nextMacrotask()
send({ type: 'done', snapshots: runner.snapshotResults, edges, errors: unhandled })
