/**
 * `.git/config`: an INI-like file.
 *
 *   [core]
 *   	repositoryformatversion = 0
 *   [user]
 *   	name = Ada Lovelace
 *
 * Keys are read as `section.key` (`user.name`). Real Git merges several
 * files (system, global, repository) and supports subsections
 * (`[branch "main"]`); the model reads only the repository file.
 */
import { existsSync, readFileSync } from 'node:fs'

export function readConfig(file: string): Map<string, string> {
  const config = new Map<string, string>()
  if (!existsSync(file)) return config
  let section = ''
  for (const raw of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.trim()
    if (line === '' || line.startsWith('#') || line.startsWith(';')) continue
    const header = /^\[([^\]\s]+)(?:\s+"(.*)")?\]$/.exec(line)
    if (header) {
      section = header[2] === undefined ? (header[1] ?? '') : `${header[1]}.${header[2]}`
      continue
    }
    const [key = '', ...rest] = line.split('=')
    config.set(`${section}.${key.trim()}`.toLowerCase(), rest.join('=').trim())
  }
  return config
}

export function defaultConfig(): string {
  // On Windows there is no executable bit to track, so Git sets fileMode off.
  const fileMode = process.platform === 'win32' ? 'false' : 'true'
  return `[core]\n\trepositoryformatversion = 0\n\tfilemode = ${fileMode}\n\tbare = false\n`
}
