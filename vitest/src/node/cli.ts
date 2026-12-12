/**
 * The command line:
 *
 *   node src/node/cli.ts [run|watch] [filters...] [-t pattern] [-u] [--root dir]
 *
 * Like `vitest`, it watches by default in a terminal and runs once in CI or
 * when piped; `run` forces a single run, `watch` forces watching. The exit
 * code is 1 when anything failed.
 */
import { resolve } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { startVitest } from './core.ts'

export function parseArgs(argv: string[]) {
  const options = { root: process.cwd(), filters: [] as string[], update: false, watch: undefined as boolean | undefined, testNamePattern: undefined as string | undefined }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === 'run') options.watch = false
    else if (arg === 'watch') options.watch = true
    else if (arg === '-u' || arg === '--update') options.update = true
    else if (arg === '-t' || arg === '--testNamePattern') options.testNamePattern = argv[++i]
    else if (arg === '--root') options.root = argv[++i]!
    else options.filters.push(arg)
  }
  return options
}

// Run only when this file is the program, not when it is imported.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = parseArgs(process.argv.slice(2))
  const ci = Boolean(process.env.CI)
  const watch = args.watch ?? (process.stdout.isTTY === true && !ci)
  const vitest = await startVitest({ ...args, watch, ci, colors: process.stdout.isTTY === true })
  if (!watch) process.exitCode = vitest.hasFailed() ? 1 : 0
}
