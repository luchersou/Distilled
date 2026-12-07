/**
 * Line diffs: Myers' algorithm and the unified format.
 *
 * Git never stores diffs: every commit is a full snapshot. Diffs are
 * computed on demand, by comparing two blobs line by line. The question is
 * "what is the *shortest* list of deletions and insertions that turns A
 * into B?", which is the same as finding their longest common subsequence.
 *
 * Myers' algorithm (1986, still Git's default) explores edit scripts in
 * order of their length D: first every script with 0 edits, then 1, then 2…
 * It stops at the first D that reaches the end of both files, so it is fast
 * when the files are similar (the usual case), in O((N+M)·D).
 *
 * Picture a grid with A along x and B along y. Moving right deletes a line
 * of A, moving down inserts a line of B, and a diagonal (a "snake") is a
 * line both share, which is free. For each D, the algorithm only remembers
 * the furthest point reached on each diagonal k = x − y.
 */

export type Edit =
  | { readonly type: 'equal'; readonly oldIndex: number; readonly newIndex: number; readonly line: string }
  | { readonly type: 'delete'; readonly oldIndex: number; readonly newIndex: number; readonly line: string }
  | { readonly type: 'insert'; readonly oldIndex: number; readonly newIndex: number; readonly line: string }

/** Splits text into lines, keeping each line's `\n`. Only the last line can lack one. */
export function splitLines(text: string): string[] {
  return text === '' ? [] : text.split(/(?<=\n)/)
}

export function diffLines(a: readonly string[], b: readonly string[]): Edit[] {
  const n = a.length
  const m = b.length
  const max = n + m
  const offset = max + 1 // diagonals run from -max to +max; shift them to array indexes
  const v = new Int32Array(2 * max + 3)
  const trace: Int32Array[] = []

  // Forward pass: for D = 0, 1, 2…, extend every diagonal as far as possible.
  search: for (let d = 0; d <= max; d++) {
    trace.push(v.slice())
    for (let k = -d; k <= d; k += 2) {
      // Arrive on diagonal k either by moving down from k+1 (an insertion)
      // or right from k-1 (a deletion), whichever got further.
      const down = k === -d || (k !== d && (v[offset + k - 1] ?? 0) < (v[offset + k + 1] ?? 0))
      let x = down ? (v[offset + k + 1] ?? 0) : (v[offset + k - 1] ?? 0) + 1
      let y = x - k
      while (x < n && y < m && a[x] === b[y]) {
        x++ // follow the snake: shared lines cost nothing
        y++
      }
      v[offset + k] = x
      if (x >= n && y >= m) break search
    }
  }

  // Backward pass: replay the saved states from the end to recover the path.
  const edits: Edit[] = []
  let x = n
  let y = m
  for (let d = trace.length - 1; d >= 0; d--) {
    const state = trace[d] ?? v
    const k = x - y
    const down = k === -d || (k !== d && (state[offset + k - 1] ?? 0) < (state[offset + k + 1] ?? 0))
    const previousK = down ? k + 1 : k - 1
    const previousX = state[offset + previousK] ?? 0
    const previousY = previousX - previousK
    while (x > previousX && y > previousY) {
      x--
      y--
      edits.push({ type: 'equal', oldIndex: x, newIndex: y, line: a[x] ?? '' })
    }
    if (d === 0) break
    if (down) {
      y--
      edits.push({ type: 'insert', oldIndex: x, newIndex: y, line: b[y] ?? '' })
    } else {
      x--
      edits.push({ type: 'delete', oldIndex: x, newIndex: y, line: a[x] ?? '' })
    }
  }
  return edits.reverse()
}

// ---------------------------------------------------------------------------
// The unified format
// ---------------------------------------------------------------------------

/**
 * Groups edits into hunks with `context` unchanged lines around each change:
 *
 *   @@ -12,7 +12,8 @@
 *    context
 *   -removed
 *   +added
 *    context
 *
 * Two changes closer than 2 × context share one hunk.
 */
export function formatHunks(edits: readonly Edit[], context = 3): string {
  const changes = edits.flatMap((edit, i) => (edit.type === 'equal' ? [] : [i]))
  if (changes.length === 0) return ''

  const ranges: [number, number][] = []
  for (const i of changes) {
    const start = Math.max(0, i - context)
    const end = Math.min(edits.length, i + context + 1)
    const last = ranges.at(-1)
    if (last && start <= last[1]) last[1] = end
    else ranges.push([start, end])
  }

  let out = ''
  for (const [start, end] of ranges) {
    const hunk = edits.slice(start, end)
    const first = hunk[0]
    if (!first) continue
    const oldCount = hunk.filter((edit) => edit.type !== 'insert').length
    const newCount = hunk.filter((edit) => edit.type !== 'delete').length
    out += `@@ -${hunkRange(first.oldIndex, oldCount)} +${hunkRange(first.newIndex, newCount)} @@\n`
    for (const edit of hunk) {
      const sign = edit.type === 'equal' ? ' ' : edit.type === 'delete' ? '-' : '+'
      out += sign + edit.line
      if (!edit.line.endsWith('\n')) out += '\n\\ No newline at end of file\n'
    }
  }
  return out
}

/** `start,count` (1-based). A count of 1 is omitted; an empty range names the line before it. */
function hunkRange(index: number, count: number): string {
  if (count === 0) return `${index},0`
  return count === 1 ? `${index + 1}` : `${index + 1},${count}`
}

export interface DiffSide {
  readonly mode: number
  readonly oid: string
  readonly content: Buffer
}

/** One file's diff, with the same headers `git diff` prints. */
export function formatFileDiff(path: string, before: DiffSide | undefined, after: DiffSide | undefined): string {
  const mode = (side: DiffSide) => side.mode.toString(8)
  const short = (side: DiffSide | undefined) => (side ? side.oid.slice(0, 7) : '0000000')
  let out = `diff --git a/${path} b/${path}\n`
  if (!before && after) out += `new file mode ${mode(after)}\n`
  if (before && !after) out += `deleted file mode ${mode(before)}\n`
  if (before && after && before.mode !== after.mode) {
    out += `old mode ${mode(before)}\nnew mode ${mode(after)}\n`
  }
  if (before?.oid === after?.oid) return out // only the mode changed
  const sameMode = before && after && before.mode === after.mode
  out += `index ${short(before)}..${short(after)}${sameMode ? ` ${mode(before)}` : ''}\n`

  if (isBinary(before?.content) || isBinary(after?.content)) {
    return `${out}Binary files ${before ? `a/${path}` : '/dev/null'} and ${after ? `b/${path}` : '/dev/null'} differ\n`
  }
  out += `--- ${before ? `a/${path}` : '/dev/null'}\n+++ ${after ? `b/${path}` : '/dev/null'}\n`
  const text = (side: DiffSide | undefined) => splitLines(side?.content.toString('utf8') ?? '')
  const edits = diffLines(text(before), text(after))
  return out + formatHunks(edits)
}

/** Git's heuristic: a NUL byte in the first 8000 bytes means binary. */
export function isBinary(content: Buffer | undefined): boolean {
  return content !== undefined && content.subarray(0, 8000).includes(0)
}
