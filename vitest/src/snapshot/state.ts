/**
 * The snapshots of one test file, and the decision for each comparison.
 *
 *   __snapshots__/cart.test.ts.snap
 *
 *   exports[`cart > totals 1`] = `
 *   {
 *     "total": 3,
 *   }
 *   `;
 *
 * A .snap file is JavaScript: reading it is running it with an `exports`
 * object (Jest and Vitest both do this). Keys are the test's full name plus
 * a counter, since a test may take several snapshots. For each comparison:
 *
 *   matches                              → pass
 *   no snapshot yet, not in CI           → write it, pass        (added)
 *   differs, run with `-u`               → overwrite it, pass    (updated)
 *   differs, or missing in CI            → fail with a diff      (unmatched)
 *
 * Keys in the file that no test checked are obsolete; `-u` removes them.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { prettyFormat } from '../utils/pretty-format.ts'
import { saveInlineSnapshots, stripSnapshotIndentation, type InlineSnapshot } from './inline.ts'

/** `new` writes missing snapshots (the default), `all` rewrites everything (`-u`), `none` writes nothing (CI). */
export type UpdateMode = 'new' | 'all' | 'none'

export interface SnapshotResult {
  filepath: string
  added: number
  matched: number
  unmatched: number
  updated: number
  /** Obsolete: in the file, checked by no test. */
  unchecked: number
}

export interface MatchResult {
  pass: boolean
  key: string
  actual?: string
  expected?: string
}

const HEADER = '// Vitest Snapshot v1, https://vitest.dev/guide/snapshot.html'

const escapeBacktickString = (text: string) => text.replace(/`|\\|\$\{/g, '\\$&')
/** A snapshot on several lines starts and ends with a newline in the file, for readability. */
const addExtraLineBreaks = (text: string) => (text.includes('\n') ? `\n${text}\n` : text)
const removeExtraLineBreaks = (text: string) =>
  text.length > 2 && text.startsWith('\n') && text.endsWith('\n') ? text.slice(1, -1) : text

export const serialize = (value: unknown): string => prettyFormat(value).replace(/\r\n?/g, '\n')

export class SnapshotState {
  readonly testFilePath: string
  readonly snapshotPath: string
  private snapshots: Record<string, string>
  private counters = new Map<string, number>()
  private uncheckedKeys: Set<string>
  private inlineSnapshots: InlineSnapshot[] = []
  private dirty = false
  private updateSnapshot: UpdateMode
  added = 0
  matched = 0
  unmatched = 0
  updated = 0

  constructor(testFilePath: string, updateSnapshot: UpdateMode) {
    this.testFilePath = testFilePath
    this.snapshotPath = join(dirname(testFilePath), '__snapshots__', `${basename(testFilePath)}.snap`)
    this.updateSnapshot = updateSnapshot
    this.snapshots = {}
    if (existsSync(this.snapshotPath)) new Function('exports', readFileSync(this.snapshotPath, 'utf8'))(this.snapshots)
    this.uncheckedKeys = new Set(Object.keys(this.snapshots))
  }

  /** A retried test starts its snapshot count again. */
  clearTest(testName: string): void {
    this.counters.delete(testName)
  }

  /** A skipped test's snapshots are not obsolete: it simply did not run. */
  markSnapshotsAsCheckedForTest(testName: string): void {
    for (const key of this.uncheckedKeys) if (key.replace(/ \d+$/, '') === testName) this.uncheckedKeys.delete(key)
  }

  match(options: { testName: string; received: unknown; inlineSnapshot?: string; isInline: boolean; location?: { line: number; column: number } }): MatchResult {
    const { testName, received, inlineSnapshot, isInline } = options
    const count = (this.counters.get(testName) ?? 0) + 1
    this.counters.set(testName, count)
    const key = `${testName} ${count}`
    if (!isInline) this.uncheckedKeys.delete(key)

    const receivedSerialized = serialize(received)
    const stored = isInline ? inlineSnapshot : this.snapshots[key]
    const expected = stored === undefined ? undefined : isInline ? stripSnapshotIndentation(stored) : removeExtraLineBreaks(stored)
    const hasSnapshot = expected !== undefined
    const pass = expected === receivedSerialized

    if (pass) {
      this.matched++
      return { pass: true, key }
    }
    if ((hasSnapshot && this.updateSnapshot === 'all') || (!hasSnapshot && this.updateSnapshot !== 'none')) {
      if (isInline) {
        if (!options.location) throw new Error('toMatchInlineSnapshot cannot find where it was called in the test file')
        this.inlineSnapshots.push({ snapshot: receivedSerialized, file: this.testFilePath, ...options.location })
      } else {
        this.snapshots[key] = addExtraLineBreaks(receivedSerialized)
      }
      this.dirty = true
      if (hasSnapshot) this.updated++
      else this.added++
      return { pass: true, key }
    }
    this.unmatched++
    return { pass: false, key, actual: receivedSerialized, ...(expected !== undefined ? { expected } : {}) }
  }

  /** Writes what changed: the .snap file, and the test file for inline snapshots. */
  save(): SnapshotResult {
    const unchecked = this.uncheckedKeys.size
    if (this.updateSnapshot === 'all') {
      for (const key of this.uncheckedKeys) delete this.snapshots[key]
      if (unchecked > 0) this.dirty = true
    }
    const keys = Object.keys(this.snapshots).sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))
    if (this.dirty && keys.length > 0) {
      const body = keys.map((key) => `exports[\`${escapeBacktickString(key)}\`] = \`${escapeBacktickString(this.snapshots[key]!)}\`;`)
      mkdirSync(dirname(this.snapshotPath), { recursive: true })
      writeFileSync(this.snapshotPath, `${HEADER}\n\n${body.join('\n\n')}\n`)
    } else if (this.dirty && keys.length === 0 && existsSync(this.snapshotPath)) {
      rmSync(this.snapshotPath)
    }
    if (this.inlineSnapshots.length > 0) {
      const code = readFileSync(this.testFilePath, 'utf8')
      writeFileSync(this.testFilePath, saveInlineSnapshots(code, this.inlineSnapshots))
    }
    return {
      filepath: this.testFilePath,
      added: this.added,
      matched: this.matched,
      unmatched: this.unmatched,
      updated: this.updated,
      unchecked: this.updateSnapshot === 'all' ? 0 : unchecked,
    }
  }
}
