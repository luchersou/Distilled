/**
 * Converting between the index's flat list of paths and nested tree objects.
 *
 *   index (flat, sorted)            trees (nested)
 *   README.md     → blob a1…        tree ─┬─ README.md  blob a1…
 *   src/main.ts   → blob b2…              └─ src  tree ─┬─ main.ts  blob b2…
 *   src/util.ts   → blob c3…                            └─ util.ts  blob c3…
 *
 * `writeTree` goes left to right (what `git commit` does), `flattenTree`
 * goes right to left (what checkout, status and merge need: comparing two
 * snapshots path by path is easy when both are flat maps).
 */
import { FileMode, type ObjectId, type ObjectStore, type TreeEntry } from './objects.ts'

export interface FlatEntry {
  /** As a number, like the index: 0o100644 or 0o100755. */
  readonly mode: number
  readonly oid: ObjectId
}

/** A whole snapshot: path → (mode, blob id). */
export type FlatTree = Map<string, FlatEntry>

/**
 * Writes one tree per directory, deepest first, and returns the root id.
 * A subdirectory that did not change produces the same bytes, hence the
 * same id, and is not stored again: a commit touching one file in a large
 * project writes only the trees on the path from that file to the root.
 */
export function writeTree(store: ObjectStore, files: Iterable<[string, FlatEntry]>): ObjectId {
  interface Dir {
    files: TreeEntry[]
    dirs: Map<string, Dir>
  }
  const root: Dir = { files: [], dirs: new Map() }
  for (const [path, { mode, oid }] of files) {
    const parts = path.split('/')
    const name = parts.pop() ?? ''
    let dir = root
    for (const part of parts) {
      let child = dir.dirs.get(part)
      if (!child) dir.dirs.set(part, (child = { files: [], dirs: new Map() }))
      dir = child
    }
    dir.files.push({ mode: mode.toString(8), name, oid })
  }
  const write = (dir: Dir): ObjectId => {
    const subtrees = [...dir.dirs].map(([name, child]): TreeEntry => ({ mode: FileMode.tree, name, oid: write(child) }))
    return store.write({ type: 'tree', entries: [...dir.files, ...subtrees] })
  }
  return write(root)
}

/** Reads a tree recursively into a flat map. `undefined` is the empty snapshot. */
export function flattenTree(store: ObjectStore, treeOid: ObjectId | undefined): FlatTree {
  const flat: FlatTree = new Map()
  const walk = (oid: ObjectId, prefix: string): void => {
    for (const entry of store.readAs(oid, 'tree').entries) {
      const path = prefix + entry.name
      if (entry.mode === FileMode.tree) walk(entry.oid, `${path}/`)
      else flat.set(path, { mode: Number.parseInt(entry.mode, 8), oid: entry.oid })
    }
  }
  if (treeOid) walk(treeOid, '')
  return new Map([...flat].sort(([a], [b]) => Buffer.compare(Buffer.from(a), Buffer.from(b))))
}

/** The snapshot of a commit (empty for an unborn branch). */
export function commitSnapshot(store: ObjectStore, commitOid: ObjectId | undefined): FlatTree {
  return flattenTree(store, commitOid ? store.readAs(commitOid, 'commit').tree : undefined)
}

export function sameEntry(a: FlatEntry | undefined, b: FlatEntry | undefined): boolean {
  return a?.oid === b?.oid && a?.mode === b?.mode
}
