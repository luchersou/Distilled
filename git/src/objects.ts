/**
 * The object database: Git's real data model.
 *
 * Everything Git stores is one of four immutable objects, named by the
 * SHA-1 of its own bytes:
 *
 *   blob    the content of a file (no name, no mode)
 *   tree    a directory: a sorted list of (mode, name, id of a blob or tree)
 *   commit  a tree (the snapshot) + parent commits + author + message
 *   tag     an annotated tag: a name and a message pointing at an object
 *
 * Because the name *is* the hash of the content, the store is
 * content-addressed: writing the same file twice stores it once, two
 * identical directories share one tree, and a commit id commits to its whole
 * history (change one byte anywhere and every id above it changes).
 * Branches, the index, merges: everything else is built on top of this.
 *
 * On disk each object is a "loose object": the bytes `<type> <size>\0<body>`,
 * zlib-compressed, at `.git/objects/<first 2 hex>/<other 38 hex>`.
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { deflateSync, inflateSync } from 'node:zlib'

/** 40 lowercase hex characters: the SHA-1 of an object. */
export type ObjectId = string

export type ObjectType = 'blob' | 'tree' | 'commit' | 'tag'

/** File modes Git records. It only knows these, not full Unix permissions. */
export const FileMode = {
  file: '100644',
  executable: '100755',
  symlink: '120000',
  tree: '40000',
} as const

export interface Blob {
  readonly type: 'blob'
  readonly content: Buffer
}

export interface TreeEntry {
  readonly mode: string
  readonly name: string
  readonly oid: ObjectId
}

export interface Tree {
  readonly type: 'tree'
  readonly entries: readonly TreeEntry[]
}

/** Who and when: `Ada Lovelace <ada@example.com> 1700000000 +0100`. */
export interface Signature {
  readonly name: string
  readonly email: string
  /** Seconds since the epoch. */
  readonly timestamp: number
  /** Offset from UTC as Git writes it, such as `+0100` or `-0300`. */
  readonly timezone: string
}

export interface Commit {
  readonly type: 'commit'
  readonly tree: ObjectId
  /** None for a root commit, one normally, two (or more) for a merge. */
  readonly parents: readonly ObjectId[]
  readonly author: Signature
  readonly committer: Signature
  readonly message: string
}

export interface Tag {
  readonly type: 'tag'
  readonly object: ObjectId
  readonly objectType: ObjectType
  readonly tag: string
  readonly tagger: Signature
  readonly message: string
}

export type GitObject = Blob | Tree | Commit | Tag

// ---------------------------------------------------------------------------
// Serialization: object → body bytes, and back
// ---------------------------------------------------------------------------

export function serialize(object: GitObject): Buffer {
  switch (object.type) {
    case 'blob':
      return object.content
    case 'tree':
      return serializeTree(object.entries)
    case 'commit': {
      const lines = [`tree ${object.tree}`]
      for (const parent of object.parents) lines.push(`parent ${parent}`)
      lines.push(`author ${formatSignature(object.author)}`)
      lines.push(`committer ${formatSignature(object.committer)}`)
      return Buffer.from(`${lines.join('\n')}\n\n${object.message}`)
    }
    case 'tag':
      return Buffer.from(
        `object ${object.object}\ntype ${object.objectType}\ntag ${object.tag}\n` +
          `tagger ${formatSignature(object.tagger)}\n\n${object.message}`,
      )
  }
}

/**
 * Tree entries are binary: `<mode> <name>\0<20 raw bytes of the id>`.
 *
 * They must be sorted in Git's order, which compares a directory as if its
 * name ended in `/`. So `foo.txt` comes before the directory `foo`
 * (`.` < `/`), but after a *file* named `foo`. Getting this wrong produces a
 * different hash, and real Git would call the tree corrupt.
 */
function serializeTree(entries: readonly TreeEntry[]): Buffer {
  const sorted = [...entries].sort((a, b) => compareBytes(treeSortKey(a), treeSortKey(b)))
  return Buffer.concat(
    sorted.flatMap((entry) => [Buffer.from(`${entry.mode} ${entry.name}\0`), Buffer.from(entry.oid, 'hex')]),
  )
}

function treeSortKey(entry: TreeEntry): Buffer {
  return Buffer.from(entry.mode === FileMode.tree ? `${entry.name}/` : entry.name)
}

export function compareBytes(a: Buffer, b: Buffer): number {
  return Buffer.compare(a, b)
}

export function parse(type: ObjectType, body: Buffer): GitObject {
  switch (type) {
    case 'blob':
      return { type, content: body }
    case 'tree':
      return { type, entries: parseTree(body) }
    case 'commit': {
      const { headers, message } = parseHeaders(body)
      return {
        type,
        tree: header(headers, 'tree'),
        parents: headers.filter(([key]) => key === 'parent').map(([, value]) => value),
        author: parseSignature(header(headers, 'author')),
        committer: parseSignature(header(headers, 'committer')),
        message,
      }
    }
    case 'tag': {
      const { headers, message } = parseHeaders(body)
      return {
        type,
        object: header(headers, 'object'),
        objectType: header(headers, 'type') as ObjectType,
        tag: header(headers, 'tag'),
        tagger: parseSignature(header(headers, 'tagger')),
        message,
      }
    }
  }
}

function parseTree(body: Buffer): TreeEntry[] {
  const entries: TreeEntry[] = []
  let offset = 0
  while (offset < body.length) {
    const space = body.indexOf(0x20, offset)
    const nul = body.indexOf(0, space)
    entries.push({
      mode: body.toString('utf8', offset, space),
      name: body.toString('utf8', space + 1, nul),
      oid: body.toString('hex', nul + 1, nul + 21),
    })
    offset = nul + 21
  }
  return entries
}

/** Commits and tags are text: `key value` lines, a blank line, the message. */
function parseHeaders(body: Buffer): { headers: [string, string][]; message: string } {
  const text = body.toString('utf8')
  const blank = text.indexOf('\n\n')
  const head = blank === -1 ? text : text.slice(0, blank)
  const headers: [string, string][] = []
  for (const line of head.split('\n')) {
    // A line starting with a space continues the previous header (as in a
    // `gpgsig` signature). The model keeps it but does not interpret it.
    const last = headers.at(-1)
    if (line.startsWith(' ') && last) last[1] += `\n${line.slice(1)}`
    else {
      const space = line.indexOf(' ')
      headers.push([line.slice(0, space), line.slice(space + 1)])
    }
  }
  return { headers, message: blank === -1 ? '' : text.slice(blank + 2) }
}

function header(headers: [string, string][], key: string): string {
  const found = headers.find(([name]) => name === key)
  if (!found) throw new Error(`corrupt object: missing '${key}' header`)
  return found[1]
}

export function formatSignature(sig: Signature): string {
  return `${sig.name} <${sig.email}> ${sig.timestamp} ${sig.timezone}`
}

export function parseSignature(text: string): Signature {
  const match = /^(.*) <(.*)> (\d+) ([+-]\d{4})$/.exec(text)
  if (!match) throw new Error(`corrupt signature: ${text}`)
  const [, name = '', email = '', timestamp = '0', timezone = '+0000'] = match
  return { name, email, timestamp: Number(timestamp), timezone }
}

/** `-180` minutes (what `Date#getTimezoneOffset` returns in UTC+3) → `+0300`. */
export function formatTimezone(offsetMinutes: number): string {
  const east = -offsetMinutes
  const abs = Math.abs(east)
  const hh = String(Math.floor(abs / 60)).padStart(2, '0')
  const mm = String(abs % 60).padStart(2, '0')
  return `${east < 0 ? '-' : '+'}${hh}${mm}`
}

// ---------------------------------------------------------------------------
// Hashing
// ---------------------------------------------------------------------------

/** The id is the SHA-1 of a small header plus the body. */
export function hashObject(type: ObjectType, body: Buffer): ObjectId {
  return createHash('sha1').update(`${type} ${body.length}\0`).update(body).digest('hex')
}

export function idOf(object: GitObject): ObjectId {
  return hashObject(object.type, serialize(object))
}

// ---------------------------------------------------------------------------
// The store
// ---------------------------------------------------------------------------

export class ObjectStore {
  readonly #dir: string

  constructor(gitDir: string) {
    this.#dir = join(gitDir, 'objects')
  }

  #path(oid: ObjectId): string {
    return join(this.#dir, oid.slice(0, 2), oid.slice(2))
  }

  /**
   * Writes an object and returns its id. Writing an object that already
   * exists is a no-op: same content, same name, same file. That is why
   * `git add` of an unchanged file, or a commit that reuses most of the
   * previous tree, costs almost nothing.
   */
  write(object: GitObject): ObjectId {
    const body = serialize(object)
    const oid = hashObject(object.type, body)
    const path = this.#path(oid)
    if (!existsSync(path)) {
      mkdirSync(join(this.#dir, oid.slice(0, 2)), { recursive: true })
      const data = deflateSync(Buffer.concat([Buffer.from(`${object.type} ${body.length}\0`), body]))
      // Write to a temporary name and rename: a reader never sees half an object.
      const temp = `${path}.tmp-${process.pid}`
      writeFileSync(temp, data)
      renameSync(temp, path)
    }
    return oid
  }

  has(oid: ObjectId): boolean {
    return existsSync(this.#path(oid))
  }

  read(oid: ObjectId): GitObject {
    const path = this.#path(oid)
    if (!existsSync(path)) throw new Error(`object not found: ${oid}`)
    const data = inflateSync(readFileSync(path))
    const nul = data.indexOf(0)
    const [type, size] = data.toString('utf8', 0, nul).split(' ') as [ObjectType, string]
    const body = data.subarray(nul + 1)
    if (body.length !== Number(size)) throw new Error(`corrupt object ${oid}: wrong size`)
    return parse(type, body)
  }

  /** Reads an object and checks it has the expected type. */
  readAs<T extends ObjectType>(oid: ObjectId, type: T): Extract<GitObject, { type: T }> {
    const object = this.read(oid)
    if (object.type !== type) throw new Error(`${oid} is a ${object.type}, not a ${type}`)
    return object as Extract<GitObject, { type: T }>
  }

  /** Every id that starts with `prefix`: how `git show 1a2b3c` finds its object. */
  findByPrefix(prefix: string): ObjectId[] {
    const dir = join(this.#dir, prefix.slice(0, 2))
    if (prefix.length < 2 || !existsSync(dir)) return []
    return readdirSync(dir)
      .filter((name) => name.length === 38 && name.startsWith(prefix.slice(2)))
      .map((name) => prefix.slice(0, 2) + name)
  }
}
