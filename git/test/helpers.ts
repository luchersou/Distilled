import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { onTestFinished } from 'vitest'
import { Repository, type RepositoryOptions } from '../src/index.ts'

/** A fresh directory, deleted when the current test finishes. */
export function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'mini-git-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

export const IDENTITY = { name: 'Ada Lovelace', email: 'ada@example.com' }
export const EPOCH = 1_700_000_000

/** A repository with a fixed identity and a clock that ticks one minute per commit. */
export function tempRepo(options: RepositoryOptions = {}) {
  let seconds = EPOCH
  const repo = Repository.init(tempDir(), {
    identity: IDENTITY,
    timezone: '+0000',
    now: () => (seconds += 60) * 1000,
    ...options,
  })
  const write = (path: string, content: string) => {
    const full = join(repo.root, path)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, content)
  }
  return {
    repo,
    write,
    read: (path: string) => readFileSync(join(repo.root, path), 'utf8'),
    remove: (path: string) => rmSync(join(repo.root, path)),
    /** Writes files, stages everything and commits. */
    commit(message: string, files: Record<string, string> = {}) {
      for (const [path, content] of Object.entries(files)) write(path, content)
      repo.add(['.'])
      return repo.commit(message)
    },
  }
}

export const hasGit = spawnSync('git', ['--version']).status === 0

/**
 * Runs the real `git`, isolated from the user's configuration (no global
 * or system config: on Windows, the system config usually turns on
 * `core.autocrlf`, which would rewrite line endings).
 */
export function git(cwd: string, args: string[], env: Record<string, string> = {}): string {
  const globalConfig = join(tempDir(), 'gitconfig')
  writeFileSync(globalConfig, '')
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: globalConfig,
      GIT_AUTHOR_NAME: IDENTITY.name,
      GIT_AUTHOR_EMAIL: IDENTITY.email,
      GIT_COMMITTER_NAME: IDENTITY.name,
      GIT_COMMITTER_EMAIL: IDENTITY.email,
      ...env,
    },
  })
}
