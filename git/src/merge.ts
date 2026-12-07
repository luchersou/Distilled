/**
 * Three-way merge.
 *
 * Comparing just "ours" and "theirs" cannot tell who changed what: if a
 * line differs, did we add it or did they delete it? The answer comes from
 * a third version, the **merge base**: the most recent commit both sides
 * share. Then, for every file and every region of lines:
 *
 *   base == ours    → only they changed it   → take theirs
 *   base == theirs  → only we changed it     → take ours
 *   ours == theirs  → both made the same change → take it
 *   otherwise       → conflict: keep both, between markers, and ask a human
 *
 * The same rule works at two levels: whole files (by blob id, which is
 * cheap, and settles most files without reading them) and lines inside a
 * file changed on both sides.
 */
import { diffLines, isBinary, splitLines } from './diff.ts'
import type { ObjectId, ObjectStore } from './objects.ts'
import { sameEntry, type FlatEntry, type FlatTree } from './trees.ts'

// ---------------------------------------------------------------------------
// Finding the merge base
// ---------------------------------------------------------------------------

/** Every commit reachable from `oid`, itself included. */
export function ancestors(store: ObjectStore, oid: ObjectId): Set<ObjectId> {
  const seen = new Set<ObjectId>()
  const queue = [oid]
  for (let next = queue.pop(); next !== undefined; next = queue.pop()) {
    if (seen.has(next)) continue
    seen.add(next)
    queue.push(...store.readAs(next, 'commit').parents)
  }
  return seen
}

export function isAncestor(store: ObjectStore, ancestor: ObjectId, of: ObjectId): boolean {
  return ancestors(store, of).has(ancestor)
}

/**
 * The best common ancestors: commits reachable from both sides that are not
 * themselves ancestors of another common ancestor. Usually there is exactly
 * one. A "criss-cross" history can have two; real Git then merges them into
 * a virtual base (the "recursive"/"ort" strategy), the model just takes one.
 *
 * (Real Git does this by painting the graph from both sides at once and
 * stopping early. Collecting full ancestor sets is slower but easier to read.)
 */
export function mergeBases(store: ObjectStore, a: ObjectId, b: ObjectId): ObjectId[] {
  const fromB = ancestors(store, b)
  const common = [...ancestors(store, a)].filter((oid) => fromB.has(oid))
  return common.filter(
    (candidate) => !common.some((other) => other !== candidate && ancestors(store, other).has(candidate)),
  )
}

// ---------------------------------------------------------------------------
// Merging the lines of one file (diff3)
// ---------------------------------------------------------------------------

export interface Labels {
  readonly ours: string
  readonly theirs: string
}

export interface TextMerge {
  readonly text: string
  readonly conflicts: number
}

/**
 * Aligns both sides against the base with two diffs, then walks the three
 * files together. "Stable" stretches are base lines both sides kept; the
 * changed stretches between them are decided by the rule at the top.
 */
export function merge3(base: string, ours: string, theirs: string, labels: Labels): TextMerge {
  const o = splitLines(base)
  const a = splitLines(ours)
  const b = splitLines(theirs)
  const inA = matches(o, a) // inA[i] = where base line i sits in ours, or -1 if we deleted it
  const inB = matches(o, b)

  const out: string[] = []
  let conflicts = 0
  const resolve = (baseLines: string[], aLines: string[], bLines: string[]): void => {
    const same = (x: string[], y: string[]) => x.length === y.length && x.every((line, i) => line === y[i])
    if (same(aLines, baseLines)) out.push(...bLines)
    else if (same(bLines, baseLines) || same(aLines, bLines)) out.push(...aLines)
    else {
      conflicts++
      out.push(
        `<<<<<<< ${labels.ours}\n`,
        ...withNewline(aLines),
        '=======\n',
        ...withNewline(bLines),
        `>>>>>>> ${labels.theirs}\n`,
      )
    }
  }

  let i = 0 // position in base
  let ia = 0 // in ours
  let ib = 0 // in theirs
  while (i < o.length || ia < a.length || ib < b.length) {
    // 1. A stable stretch: the next base line is kept, in place, by both sides.
    let stable = 0
    while (i + stable < o.length && inA[i + stable] === ia + stable && inB[i + stable] === ib + stable) stable++
    if (stable > 0) {
      out.push(...o.slice(i, i + stable))
      i += stable
      ia += stable
      ib += stable
      continue
    }
    // 2. A changed stretch, up to the next base line both sides kept.
    let sync = i
    while (sync < o.length && ((inA[sync] ?? -1) < 0 || (inB[sync] ?? -1) < 0)) sync++
    const nextA = sync < o.length ? (inA[sync] ?? a.length) : a.length
    const nextB = sync < o.length ? (inB[sync] ?? b.length) : b.length
    resolve(o.slice(i, sync), a.slice(ia, nextA), b.slice(ib, nextB))
    i = sync
    ia = nextA
    ib = nextB
  }
  return { text: out.join(''), conflicts }
}

/** For each line of `from`, its index in `to` if the diff kept it, else -1. */
function matches(from: string[], to: string[]): number[] {
  const map = new Array<number>(from.length).fill(-1)
  for (const edit of diffLines(from, to)) if (edit.type === 'equal') map[edit.oldIndex] = edit.newIndex
  return map
}

/** A conflict marker must start on its own line, even after a last line without `\n`. */
function withNewline(lines: string[]): string[] {
  const last = lines.at(-1)
  return last === undefined || last.endsWith('\n') ? lines : [...lines.slice(0, -1), `${last}\n`]
}

// ---------------------------------------------------------------------------
// Merging whole snapshots
// ---------------------------------------------------------------------------

export interface Conflict {
  readonly base: FlatEntry | undefined
  readonly ours: FlatEntry | undefined
  readonly theirs: FlatEntry | undefined
  /** What to leave in the working tree: the text with markers, or the surviving side. */
  readonly content: Buffer
  readonly reason: 'content' | 'add/add' | 'modify/delete' | 'binary'
}

export interface TreeMerge {
  /** Paths that merged cleanly, with their final entry (deleted paths are absent). */
  readonly merged: FlatTree
  readonly conflicts: Map<string, Conflict>
}

export function mergeTrees(
  store: ObjectStore,
  base: FlatTree,
  ours: FlatTree,
  theirs: FlatTree,
  labels: Labels,
): TreeMerge {
  const merged: FlatTree = new Map()
  const conflicts = new Map<string, Conflict>()
  const blob = (entry: FlatEntry | undefined) => (entry ? store.readAs(entry.oid, 'blob').content : Buffer.alloc(0))

  const paths = [...new Set([...base.keys(), ...ours.keys(), ...theirs.keys()])].sort()
  for (const path of paths) {
    const b = base.get(path)
    const o = ours.get(path)
    const t = theirs.get(path)
    // The tree-level rule, by id only: no file is read for these cases.
    const take = sameEntry(o, t) || sameEntry(b, t) ? o : sameEntry(b, o) ? t : null
    if (take !== null) {
      if (take) merged.set(path, take)
      continue
    }
    if (!o || !t) {
      // One side changed the file, the other deleted it. Neither wins.
      conflicts.set(path, { base: b, ours: o, theirs: t, content: blob(o ?? t), reason: 'modify/delete' })
      continue
    }
    // Both sides changed (or both added) the file: merge its lines.
    const mode = o.mode === b?.mode ? t.mode : o.mode
    if (isBinary(blob(b)) || isBinary(blob(o)) || isBinary(blob(t))) {
      conflicts.set(path, { base: b, ours: o, theirs: t, content: blob(o), reason: 'binary' })
      continue
    }
    const result = merge3(blob(b).toString('utf8'), blob(o).toString('utf8'), blob(t).toString('utf8'), labels)
    if (result.conflicts === 0) {
      merged.set(path, { mode, oid: store.write({ type: 'blob', content: Buffer.from(result.text) }) })
    } else {
      const reason = b ? 'content' : 'add/add'
      conflicts.set(path, { base: b, ours: o, theirs: t, content: Buffer.from(result.text), reason })
    }
  }
  return { merged, conflicts }
}
