import { describe, expect, it } from 'vitest'
import {
  diffLines,
  formatFileDiff,
  formatHunks,
  hashObject,
  merge3,
  mergeBases,
  mergeTrees,
  ObjectStore,
  splitLines,
} from '../src/index.ts'
import type { FlatTree } from '../src/trees.ts'
import { tempDir } from './helpers.ts'

const lines = (text: string) => splitLines(text)
const labels = { ours: 'HEAD', theirs: 'feature' }

describe('Myers diff', () => {
  it('finds a shortest edit script', () => {
    // The classic example from Myers' paper: ABCABBA → CBABAC takes 5 edits.
    const a = [...'ABCABBA']
    const b = [...'CBABAC']
    const edits = diffLines(a, b)
    expect(edits.filter((e) => e.type !== 'equal')).toHaveLength(5)
    // Replaying the script on A gives B.
    expect(edits.filter((e) => e.type !== 'delete').map((e) => e.line)).toEqual(b)
    expect(edits.filter((e) => e.type !== 'insert').map((e) => e.line)).toEqual(a)
  })

  it('handles empty sides', () => {
    expect(diffLines([], [])).toEqual([])
    expect(diffLines(['x\n'], []).map((e) => e.type)).toEqual(['delete'])
    expect(diffLines([], ['x\n']).map((e) => e.type)).toEqual(['insert'])
  })

  it('agrees with random reference checks', () => {
    // Property: the edit script always transforms A into B.
    let seed = 7
    const random = () => (seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31) / 2 ** 31
    for (let round = 0; round < 200; round++) {
      const a = Array.from({ length: Math.floor(random() * 12) }, () => 'abc'[Math.floor(random() * 3)] ?? '')
      const b = Array.from({ length: Math.floor(random() * 12) }, () => 'abc'[Math.floor(random() * 3)] ?? '')
      const edits = diffLines(a, b)
      expect(edits.filter((e) => e.type !== 'delete').map((e) => e.line)).toEqual(b)
      expect(edits.filter((e) => e.type !== 'insert').map((e) => e.line)).toEqual(a)
    }
  })

  it('prints unified hunks with 3 lines of context, merging close changes', () => {
    const before = lines('1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n11\n12\n13\n14\n15\n')
    const after = lines('1\n2\nthree\n4\n5\n6\n7\n8\n9\n10\n11\n12\n13\n14\n15\n16\n')
    expect(formatHunks(diffLines(before, after))).toBe(
      '@@ -1,6 +1,6 @@\n 1\n 2\n-3\n+three\n 4\n 5\n 6\n' + '@@ -13,3 +13,4 @@\n 13\n 14\n 15\n+16\n',
    )
  })

  it('marks a missing final newline', () => {
    expect(formatHunks(diffLines(lines('a\nb'), lines('a\nc')))).toBe(
      '@@ -1,2 +1,2 @@\n a\n-b\n\\ No newline at end of file\n+c\n\\ No newline at end of file\n',
    )
  })

  it('prints file headers like git diff', () => {
    const side = (text: string) => {
      const content = Buffer.from(text)
      return { mode: 0o100644, oid: hashObject('blob', content), content }
    }
    const id = hashObject('blob', Buffer.from('hi\n')).slice(0, 7)
    expect(formatFileDiff('new.txt', undefined, side('hi\n'))).toBe(
      `diff --git a/new.txt b/new.txt\nnew file mode 100644\nindex 0000000..${id}\n` +
        '--- /dev/null\n+++ b/new.txt\n@@ -0,0 +1 @@\n+hi\n',
    )
    expect(formatFileDiff('bin', side('a\0b'), side('a\0c!'))).toContain('Binary files a/bin and b/bin differ')
  })
})

describe('merge3', () => {
  const base = 'one\ntwo\nthree\nfour\nfive\n'

  it('takes changes made to different regions from both sides', () => {
    const ours = 'ONE\ntwo\nthree\nfour\nfive\n'
    const theirs = 'one\ntwo\nthree\nfour\nFIVE\nsix\n'
    expect(merge3(base, ours, theirs, labels)).toEqual({ text: 'ONE\ntwo\nthree\nfour\nFIVE\nsix\n', conflicts: 0 })
  })

  it('accepts the same change made on both sides', () => {
    const both = 'one\n2\nthree\nfour\nfive\n'
    expect(merge3(base, both, both, labels)).toEqual({ text: both, conflicts: 0 })
  })

  it('handles deletions and insertions at the edges', () => {
    const ours = 'zero\none\ntwo\nthree\nfour\nfive\n'
    const theirs = 'one\ntwo\nthree\nfour\n'
    expect(merge3(base, ours, theirs, labels).text).toBe('zero\none\ntwo\nthree\nfour\n')
  })

  it('marks overlapping changes as a conflict, keeping the rest merged', () => {
    const ours = 'ONE\ntwo\nthree (ours)\nfour\nfive\n'
    const theirs = 'one\ntwo\nthree (theirs)\nfour\nfive\n'
    expect(merge3(base, ours, theirs, labels)).toEqual({
      text:
        'ONE\ntwo\n<<<<<<< HEAD\nthree (ours)\n=======\nthree (theirs)\n>>>>>>> feature\nfour\nfive\n',
      conflicts: 1,
    })
  })

  it('treats two different additions to an empty base as a conflict', () => {
    expect(merge3('', 'a\n', 'b\n', labels).conflicts).toBe(1)
  })
})

describe('tree merge', () => {
  const setup = () => {
    const store = new ObjectStore(tempDir())
    const blob = (text: string) => ({ mode: 0o100644, oid: store.write({ type: 'blob', content: Buffer.from(text) }) })
    const tree = (files: Record<string, string>): FlatTree =>
      new Map(Object.entries(files).map(([path, text]) => [path, blob(text)]))
    return { store, tree }
  }

  it('decides most files by id alone and merges the lines of files changed on both sides', () => {
    const { store, tree } = setup()
    const base = tree({ 'same.txt': 's\n', 'ours.txt': 'o\n', 'theirs.txt': 't\n', 'both.txt': '1\n2\n3\n4\n', 'gone.txt': 'g\n' })
    const ours = tree({ 'same.txt': 's\n', 'ours.txt': 'O\n', 'theirs.txt': 't\n', 'both.txt': '1!\n2\n3\n4\n', 'gone.txt': 'g\n' })
    const theirs = tree({ 'same.txt': 's\n', 'ours.txt': 'o\n', 'theirs.txt': 'T\n', 'both.txt': '1\n2\n3\n4!\n', 'new.txt': 'n\n' })
    const result = mergeTrees(store, base, ours, theirs, labels)
    expect(result.conflicts.size).toBe(0)
    const text = (path: string) => {
      const entry = result.merged.get(path)
      return entry && store.readAs(entry.oid, 'blob').content.toString()
    }
    expect([...result.merged.keys()].sort()).toEqual(['both.txt', 'new.txt', 'ours.txt', 'same.txt', 'theirs.txt'])
    expect(text('ours.txt')).toBe('O\n')
    expect(text('theirs.txt')).toBe('T\n')
    expect(text('both.txt')).toBe('1!\n2\n3\n4!\n')
  })

  it('reports content and modify/delete conflicts', () => {
    const { store, tree } = setup()
    const base = tree({ 'a.txt': 'base\n', 'b.txt': 'base\n' })
    const ours = tree({ 'a.txt': 'ours\n', 'b.txt': 'changed\n' })
    const theirs = tree({ 'a.txt': 'theirs\n' })
    const { conflicts } = mergeTrees(store, base, ours, theirs, labels)
    expect(conflicts.get('a.txt')?.reason).toBe('content')
    expect(conflicts.get('a.txt')?.content.toString()).toContain('<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> feature\n')
    expect(conflicts.get('b.txt')?.reason).toBe('modify/delete')
    expect(conflicts.get('b.txt')?.theirs).toBeUndefined()
  })
})

describe('merge base', () => {
  it('finds the best common ancestors, including both of a criss-cross', () => {
    const store = new ObjectStore(tempDir())
    const tree = store.write({ type: 'tree', entries: [] })
    let time = 0
    const commit = (...parents: string[]) =>
      store.write({
        type: 'commit',
        tree,
        parents,
        author: { name: 'a', email: 'a', timestamp: ++time, timezone: '+0000' },
        committer: { name: 'a', email: 'a', timestamp: time, timezone: '+0000' },
        message: `${time}\n`,
      })
    const root = commit()
    const a1 = commit(root)
    const b1 = commit(root)
    expect(mergeBases(store, a1, b1)).toEqual([root])
    expect(mergeBases(store, a1, commit(a1))).toEqual([a1])

    // Criss-cross: each side merged the other's first commit.
    const a2 = commit(a1, b1)
    const b2 = commit(b1, a1)
    expect(new Set(mergeBases(store, a2, b2))).toEqual(new Set([a1, b1]))
  })
})
