/**
 * The index (a.k.a. the staging area, `.git/index`).
 *
 * The index is the *next commit, being prepared*: a flat, sorted list of
 * every tracked path with the blob id it will have. `git add` writes the blob
 * and updates the entry; `git commit` just turns the index into trees. That
 * is why a commit is fast no matter how big the repository is: nothing is
 * read from the working tree at commit time.
 *
 * Each entry also caches the file's `stat` data (size, mtime, inode…) as it
 * was when the blob was computed. `git status` compares those numbers first
 * and only re-reads and hashes files whose stat changed. In a repository of
 * 100k files, that is the difference between milliseconds and minutes.
 *
 * During a conflicted merge, a path can have up to three entries at
 * "stages" 1, 2 and 3 (base, ours, theirs) instead of the usual stage 0.
 * A commit is refused until `git add` collapses them back into stage 0.
 *
 * The file format is Git's own (version 2), so real Git can read the index
 * this model writes, and vice versa:
 *
 *   "DIRC" | version | entry count
 *   entry*  62 bytes of stat data + id + flags, then the path, NUL-padded to 8
 *   extensions (ignored here)
 *   SHA-1 of everything above
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, renameSync, statSync, type BigIntStats, writeFileSync } from 'node:fs'
import type { ObjectId } from './objects.ts'

export type Stage = 0 | 1 | 2 | 3

export interface IndexEntry {
  readonly path: string
  readonly oid: ObjectId
  /** As a number: 0o100644, 0o100755 or 0o120000. */
  readonly mode: number
  readonly stage: Stage
  readonly stat: StatData
}

/** The cached `stat` fields. Git truncates each to 32 bits. */
export interface StatData {
  readonly ctimeSeconds: number
  readonly ctimeNanoseconds: number
  readonly mtimeSeconds: number
  readonly mtimeNanoseconds: number
  readonly dev: number
  readonly ino: number
  readonly uid: number
  readonly gid: number
  readonly size: number
}

/** Stat data for an entry that did not come from the working tree (e.g. from a tree). */
export const EMPTY_STAT: StatData = {
  ctimeSeconds: 0,
  ctimeNanoseconds: 0,
  mtimeSeconds: 0,
  mtimeNanoseconds: 0,
  dev: 0,
  ino: 0,
  uid: 0,
  gid: 0,
  size: 0,
}

const u32 = (value: bigint): number => Number(BigInt.asUintN(32, value))

export function statDataFrom(stats: BigIntStats): StatData {
  return {
    ctimeSeconds: u32(stats.ctimeNs / 1_000_000_000n),
    ctimeNanoseconds: u32(stats.ctimeNs % 1_000_000_000n),
    mtimeSeconds: u32(stats.mtimeNs / 1_000_000_000n),
    mtimeNanoseconds: u32(stats.mtimeNs % 1_000_000_000n),
    dev: u32(stats.dev),
    ino: u32(stats.ino),
    uid: u32(stats.uid),
    gid: u32(stats.gid),
    size: u32(stats.size),
  }
}

/**
 * Does the file still look like it did when the entry was made? Only the
 * fields that are reliable everywhere are compared (ctime, inode and uid are
 * unstable on some filesystems, which is why Git has knobs to ignore them).
 */
export function statMatches(entry: IndexEntry, stat: StatData): boolean {
  return (
    entry.stat.size === stat.size &&
    entry.stat.mtimeSeconds === stat.mtimeSeconds &&
    entry.stat.mtimeNanoseconds === stat.mtimeNanoseconds
  )
}

/**
 * Paths sort by their bytes, then by stage. Every search, merge and
 * tree-building step relies on this order.
 */
function compareEntries(a: { path: string; stage: Stage }, b: { path: string; stage: Stage }): number {
  return Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)) || a.stage - b.stage
}

export class Index {
  #entries: IndexEntry[] = []
  /**
   * When the index file was last written, in ns. A file modified in the same
   * instant could have changed *after* its stat was recorded with the same
   * mtime: such an entry is "racily clean" and must be re-hashed.
   */
  readonly writtenAtNs: bigint

  private constructor(entries: IndexEntry[], writtenAtNs: bigint) {
    this.#entries = entries
    this.writtenAtNs = writtenAtNs
  }

  static empty(): Index {
    return new Index([], 0n)
  }

  static fromEntries(entries: IndexEntry[]): Index {
    return new Index([...entries].sort(compareEntries), 0n)
  }

  entries(): readonly IndexEntry[] {
    return this.#entries
  }

  get(path: string, stage: Stage = 0): IndexEntry | undefined {
    return this.#entries.find((entry) => entry.path === path && entry.stage === stage)
  }

  /** Stage 0 entries only: what the next commit will contain. */
  tracked(): Map<string, IndexEntry> {
    return new Map(this.#entries.filter((entry) => entry.stage === 0).map((entry) => [entry.path, entry]))
  }

  /** Paths with unresolved conflict stages. */
  conflicts(): string[] {
    return [...new Set(this.#entries.filter((entry) => entry.stage > 0).map((entry) => entry.path))]
  }

  /**
   * Adds or replaces an entry. Adding a stage 0 entry also removes the
   * path's conflict stages: that is what "marking a conflict as resolved"
   * with `git add` means.
   */
  set(entry: IndexEntry): void {
    this.#entries = this.#entries.filter(
      (other) =>
        other.path !== entry.path || (entry.stage !== 0 && other.stage !== 0 && other.stage !== entry.stage),
    )
    this.#entries.push(entry)
    this.#entries.sort(compareEntries)
  }

  /** Removes a path at every stage. */
  remove(path: string): void {
    this.#entries = this.#entries.filter((entry) => entry.path !== path)
  }

  // -------------------------------------------------------------------------
  // The binary format
  // -------------------------------------------------------------------------

  static read(file: string): Index {
    if (!existsSync(file)) return Index.empty()
    const data = readFileSync(file)
    const checksum = createHash('sha1').update(data.subarray(0, -20)).digest()
    if (!checksum.equals(data.subarray(-20))) throw new Error('index file corrupt: bad checksum')
    if (data.toString('latin1', 0, 4) !== 'DIRC') throw new Error('index file corrupt: bad signature')
    const version = data.readUInt32BE(4)
    if (version !== 2 && version !== 3) throw new Error(`index version ${version} is not supported`)

    const entries: IndexEntry[] = []
    let offset = 12
    for (let i = data.readUInt32BE(8); i > 0; i--) {
      const start = offset
      const field = (n: number): number => data.readUInt32BE(start + n * 4)
      const stat: StatData = {
        ctimeSeconds: field(0),
        ctimeNanoseconds: field(1),
        mtimeSeconds: field(2),
        mtimeNanoseconds: field(3),
        dev: field(4),
        ino: field(5),
        uid: field(7),
        gid: field(8),
        size: field(9),
      }
      const mode = field(6)
      const oid = data.toString('hex', start + 40, start + 60)
      const flags = data.readUInt16BE(start + 60)
      offset = start + 62
      if (flags & 0x4000) offset += 2 // version 3: "extended" flags (intent-to-add…)
      const nul = data.indexOf(0, offset)
      const path = data.toString('utf8', offset, nul)
      // The entry (from its start) is padded with 1 to 8 NULs to a multiple of 8.
      offset = start + Math.ceil((nul - start + 1) / 8) * 8
      entries.push({ path, oid, mode, stage: ((flags >> 12) & 3) as Stage, stat })
    }
    // Whatever is left before the checksum is extensions (cached trees,
    // the untracked cache…). They are optional optimizations: skip them.
    return new Index(entries, statSync(file, { bigint: true }).mtimeNs)
  }

  write(file: string): void {
    const parts: Buffer[] = []
    const header = Buffer.alloc(12)
    header.write('DIRC', 0, 'latin1')
    header.writeUInt32BE(2, 4)
    header.writeUInt32BE(this.#entries.length, 8)
    parts.push(header)

    for (const entry of this.#entries) {
      const path = Buffer.from(entry.path)
      const length = Math.ceil((62 + path.length + 1) / 8) * 8
      const buffer = Buffer.alloc(length) // zero-filled: the padding is free
      const { stat } = entry
      const fields = [
        stat.ctimeSeconds,
        stat.ctimeNanoseconds,
        stat.mtimeSeconds,
        stat.mtimeNanoseconds,
        stat.dev,
        stat.ino,
        entry.mode,
        stat.uid,
        stat.gid,
        stat.size,
      ]
      fields.forEach((value, n) => buffer.writeUInt32BE(value >>> 0, n * 4))
      buffer.write(entry.oid, 40, 'hex')
      // flags: 2 bits of stage, 12 bits of path length (capped at 0xFFF).
      buffer.writeUInt16BE((entry.stage << 12) | Math.min(path.length, 0xfff), 60)
      path.copy(buffer, 62)
      parts.push(buffer)
    }

    const body = Buffer.concat(parts)
    const checksum = createHash('sha1').update(body).digest()
    // Real Git takes `index.lock` here, exactly like for refs.
    const lock = `${file}.lock`
    writeFileSync(lock, Buffer.concat([body, checksum]), { flag: 'wx' })
    renameSync(lock, file)
  }
}
