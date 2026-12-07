/**
 * The working tree: the plain files you edit.
 *
 * Git keeps three versions of every file, and most commands move data
 * between them:
 *
 *   HEAD (last commit) ──reset──  index (next commit)  ──checkout──  working tree
 *                      ──commit──►                     ◄────add─────
 *
 * This file handles the third one: listing files (skipping `.git` and
 * ignored paths), reading them, and writing them back on checkout.
 */
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'

/** File modes as the index stores them (numbers); trees store the same in octal text. */
export const FILE_MODE = 0o100644
export const EXECUTABLE_MODE = 0o100755

export class WorkTree {
  readonly root: string

  constructor(root: string) {
    this.root = root
  }

  /** Read on every call, like Git: editing `.gitignore` takes effect at once. */
  ignoreRules(): IgnoreRules {
    return IgnoreRules.load(this.root)
  }

  /** Every file under `dir` (relative, `/`-separated), minus `.git` and ignored paths. */
  list(dir = ''): string[] {
    const files: string[] = []
    const ignore = this.ignoreRules()
    const walk = (relative: string): void => {
      for (const entry of readdirSync(join(this.root, relative), { withFileTypes: true })) {
        const path = relative ? `${relative}/${entry.name}` : entry.name
        if (entry.name === '.git') continue
        if (entry.isDirectory()) {
          if (!ignore.isIgnored(path, true)) walk(path)
        } else if (entry.isFile() && !ignore.isIgnored(path, false)) {
          files.push(path)
        }
        // Symlinks, sockets… are skipped: the model only tracks regular files.
      }
    }
    if (dir === '' || isDirectory(join(this.root, dir))) walk(dir)
    return files.sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
  }

  isIgnored(path: string): boolean {
    return this.ignoreRules().isIgnored(path, false)
  }

  exists(path: string): boolean {
    const full = join(this.root, path)
    return existsSync(full) && lstatSync(full).isFile()
  }

  read(path: string): Buffer {
    return readFileSync(join(this.root, path))
  }

  stat(path: string) {
    return statSync(join(this.root, path), { bigint: true })
  }

  /**
   * Git records only "executable or not". On Windows there is no such bit,
   * so (like Git with `core.fileMode = false`) every file is a plain file.
   */
  mode(path: string): number {
    if (process.platform === 'win32') return FILE_MODE
    return Number(this.stat(path).mode) & 0o111 ? EXECUTABLE_MODE : FILE_MODE
  }

  write(path: string, content: Buffer | string, mode = FILE_MODE): void {
    const full = join(this.root, path)
    // A directory may stand where the file goes (or the other way round).
    if (existsSync(full) && statSync(full).isDirectory()) rmSync(full, { recursive: true })
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, content)
    if (process.platform !== 'win32') chmodSync(full, mode === EXECUTABLE_MODE ? 0o755 : 0o644)
  }

  /** Deletes a file, then any directories it leaves empty (Git does not track directories). */
  remove(path: string): void {
    const full = join(this.root, path)
    rmSync(full, { force: true })
    for (let dir = dirname(full); dir.length > this.root.length; dir = dirname(dir)) {
      if (!existsSync(dir) || readdirSync(dir).length > 0) break
      rmdirSync(dir)
    }
  }
}

function isDirectory(path: string): boolean {
  return existsSync(path) && statSync(path).isDirectory()
}

/**
 * `.gitignore` rules from the root of the working tree, and from
 * `.git/info/exclude`. Supported:
 *
 *   build/     a directory named build, anywhere
 *   *.log      any file whose name matches, anywhere
 *   /todo.txt  only at the root (a slash inside the pattern also anchors it)
 *   !keep.log  negation: un-ignores what an earlier rule ignored
 *   **         any number of directories
 *
 * The last matching rule wins. Ignore rules only apply to *untracked* files:
 * a file already in the index stays tracked even if a rule matches it.
 */
export class IgnoreRules {
  readonly #rules: { regex: RegExp; negate: boolean; directoryOnly: boolean }[] = []

  static load(root: string): IgnoreRules {
    const rules = new IgnoreRules()
    for (const file of [join(root, '.git', 'info', 'exclude'), join(root, '.gitignore')]) {
      if (existsSync(file)) rules.add(readFileSync(file, 'utf8'))
    }
    return rules
  }

  add(text: string): void {
    for (const raw of text.split(/\r?\n/)) {
      let pattern = raw.trimEnd()
      if (pattern === '' || pattern.startsWith('#')) continue
      const negate = pattern.startsWith('!')
      if (negate) pattern = pattern.slice(1)
      const directoryOnly = pattern.endsWith('/')
      if (directoryOnly) pattern = pattern.slice(0, -1)
      const anchored = pattern.includes('/')
      if (pattern.startsWith('/')) pattern = pattern.slice(1)
      const body = globToRegex(pattern)
      this.#rules.push({ regex: new RegExp(anchored ? `^${body}$` : `(^|/)${body}$`), negate, directoryOnly })
    }
  }

  isIgnored(path: string, isDirectory: boolean): boolean {
    // A file inside an ignored directory is ignored too.
    const parts = path.split('/')
    for (let i = 1; i < parts.length; i++) {
      if (this.#match(parts.slice(0, i).join('/'), true)) return true
    }
    return this.#match(path, isDirectory)
  }

  #match(path: string, isDirectory: boolean): boolean {
    let ignored = false
    for (const rule of this.#rules) {
      if (rule.directoryOnly && !isDirectory) continue
      if (rule.regex.test(path)) ignored = !rule.negate
    }
    return ignored
  }
}

function globToRegex(glob: string): string {
  let regex = ''
  for (let i = 0; i < glob.length; i++) {
    const char = glob[i] ?? ''
    if (char === '*' && glob[i + 1] === '*') {
      // `**/` matches zero or more directories; a trailing `**` matches everything.
      regex += glob[i + 2] === '/' ? '(?:.*/)?' : '.*'
      i += glob[i + 2] === '/' ? 2 : 1
    } else if (char === '*') regex += '[^/]*'
    else if (char === '?') regex += '[^/]'
    else regex += char.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  }
  return regex
}
