/**
 * References: human names for commits.
 *
 * Objects are immutable and named by hashes, which nobody wants to type.
 * A ref is the one mutable thing in Git: a small file holding an object id.
 *
 *   .git/refs/heads/main     → a1b2c3…   a branch is *only* this file
 *   .git/refs/tags/v1.0      → d4e5f6…
 *   .git/HEAD                → "ref: refs/heads/main"   (a symbolic ref)
 *
 * So creating a branch writes 41 bytes, and committing on a branch means:
 * write the new objects, then move the branch file to the new commit.
 * HEAD normally points at a branch (symbolically). When it holds an id
 * directly, it is "detached".
 *
 * Every update goes through a lock file (`<ref>.lock`, created exclusively,
 * then renamed over the ref), so two Git processes cannot both move a branch
 * at once, and a crash never leaves a half-written ref.
 */
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  rmdirSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import type { ObjectId } from './objects.ts'

const SYMBOLIC = 'ref: '

export class RefStore {
  readonly #gitDir: string

  constructor(gitDir: string) {
    this.#gitDir = gitDir
  }

  /** The raw content of a ref: an id, or `ref: <target>` for a symbolic ref. */
  read(name: string): string | undefined {
    const path = join(this.#gitDir, name)
    if (existsSync(path) && statSync(path).isFile()) return readFileSync(path, 'utf8').trim()
    return this.#packed().get(name)
  }

  /** Follows symbolic refs until it reaches an id. Undefined for an unborn branch. */
  resolve(name: string): ObjectId | undefined {
    let value = this.read(name)
    for (let depth = 0; value?.startsWith(SYMBOLIC); depth++) {
      if (depth > 5) throw new Error(`symbolic ref loop at ${name}`)
      value = this.read(value.slice(SYMBOLIC.length))
    }
    return value
  }

  /** Where a symbolic ref points (`refs/heads/main` for HEAD), if it is one. */
  symbolicTarget(name: string): string | undefined {
    const value = this.read(name)
    return value?.startsWith(SYMBOLIC) ? value.slice(SYMBOLIC.length) : undefined
  }

  exists(name: string): boolean {
    return this.read(name) !== undefined
  }

  /** Points `name` at an id. On a symbolic ref this moves its target instead. */
  update(name: string, oid: ObjectId): void {
    this.#write(this.symbolicTarget(name) ?? name, `${oid}\n`)
  }

  /** Makes `name` a symbolic ref. `HEAD` → `refs/heads/main` is a branch switch. */
  setSymbolic(name: string, target: string): void {
    this.#write(name, `${SYMBOLIC}${target}\n`)
  }

  /** Replaces `name` itself (never its target): how HEAD becomes detached. */
  setDirect(name: string, oid: ObjectId): void {
    this.#write(name, `${oid}\n`)
  }

  delete(name: string): void {
    const path = join(this.#gitDir, name)
    rmSync(path, { force: true })
    // Remove directories left empty (refs/heads/feature/ after deleting feature/x).
    for (let dir = dirname(path); dir !== join(this.#gitDir, 'refs'); dir = dirname(dir)) {
      if (!existsSync(dir) || readdirSync(dir).length > 0) break
      rmdirSync(dir)
    }
    // A packed ref would come back from the dead. Real Git rewrites
    // packed-refs here; the model refuses instead.
    if (this.#packed().has(name)) throw new Error(`cannot delete packed ref ${name}`)
  }

  /** Every ref under a prefix such as `refs/heads/`, with its id. */
  list(prefix: string): Map<string, ObjectId> {
    const refs = new Map<string, ObjectId>()
    for (const [name, oid] of this.#packed()) if (name.startsWith(prefix)) refs.set(name, oid)
    const walk = (relative: string): void => {
      const dir = join(this.#gitDir, relative)
      if (!existsSync(dir)) return
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const name = `${relative}${entry.name}`
        if (entry.isDirectory()) walk(`${name}/`)
        else if (!entry.name.endsWith('.lock')) refs.set(name, readFileSync(join(dir, entry.name), 'utf8').trim())
      }
    }
    walk(prefix)
    return new Map([...refs].sort(([a], [b]) => (a < b ? -1 : 1)))
  }

  /**
   * The lock file protocol. `wx` fails if the lock already exists, which
   * means another process is updating this ref right now.
   */
  #write(name: string, content: string): void {
    const path = join(this.#gitDir, name)
    const lock = `${path}.lock`
    mkdirSync(dirname(path), { recursive: true })
    try {
      writeFileSync(lock, content, { flag: 'wx' })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new Error(`unable to lock ${name}: ${lock} exists (another git process running?)`)
      }
      throw error
    }
    renameSync(lock, path)
  }

  /**
   * `git gc` moves refs into one `packed-refs` file (`<id> <name>` per line).
   * A loose ref file always wins over a packed one. The model reads packed
   * refs, so it can open repositories real Git has packed, but never writes them.
   */
  #packed(): Map<string, ObjectId> {
    const path = join(this.#gitDir, 'packed-refs')
    const refs = new Map<string, ObjectId>()
    if (!existsSync(path)) return refs
    for (const line of readFileSync(path, 'utf8').split('\n')) {
      if (line === '' || line.startsWith('#') || line.startsWith('^')) continue
      const [oid = '', name = ''] = line.split(' ')
      refs.set(name, oid)
    }
    return refs
  }
}

/** `refs/heads/main` → `main`. */
export function shortName(ref: string): string {
  return ref.replace(/^refs\/(heads|tags|remotes)\//, '')
}

/**
 * Git's rules for ref names (a subset of `git check-ref-format`): no
 * spaces, no `..`, no `~^:?*[\`, no leading `-` or `/`, no `.lock` suffix…
 * Most of them exist because those characters mean something in revisions.
 */
export function isValidRefName(name: string): boolean {
  return (
    name.length > 0 &&
    !name.startsWith('-') &&
    !name.startsWith('/') &&
    !name.endsWith('/') &&
    !name.endsWith('.') &&
    !name.endsWith('.lock') &&
    !name.includes('..') &&
    !name.includes('//') &&
    !name.includes('@{') &&
    !name.split('/').some((part) => part.startsWith('.')) &&
    !/[\x00-\x20~^:?*[\\\x7f]/.test(name) &&
    name !== '@'
  )
}
