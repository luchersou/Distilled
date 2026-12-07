import { appendFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Repository } from '../src/index.ts'
import { run } from '../src/main.ts'
import { tempRepo } from './helpers.ts'

describe('add, commit, status', () => {
  it('moves changes from the working tree to the index to a commit', () => {
    const { repo, write } = tempRepo()
    expect(repo.head()).toBeUndefined() // unborn branch
    expect(repo.currentBranch()).toBe('main')

    write('README.md', '# Hello\n')
    write('src/app.ts', 'export {}\n')
    expect(repo.status().untracked).toEqual(['README.md', 'src/app.ts'])

    repo.add(['README.md'])
    expect(repo.status()).toMatchObject({
      staged: [{ path: 'README.md', change: 'added' }],
      untracked: ['src/app.ts'],
    })

    repo.add(['src'])
    const first = repo.commit('First commit')
    expect(repo.head()).toBe(first)
    expect(repo.refs.resolve('refs/heads/main')).toBe(first)
    expect(repo.status()).toMatchObject({ staged: [], unstaged: [], untracked: [] })

    const commit = repo.objects.readAs(first, 'commit')
    expect(commit.parents).toEqual([])
    expect(commit.message).toBe('First commit\n')
  })

  it('reports staged and unstaged changes separately', () => {
    const { repo, write, remove, commit } = tempRepo()
    commit('init', { 'a.txt': 'a\n', 'b.txt': 'b\n', 'c.txt': 'c\n' })
    write('a.txt', 'a2\n')
    repo.add(['a.txt'])
    write('a.txt', 'a3\n') // staged *and* modified again
    write('b.txt', 'b2\n')
    remove('c.txt')
    const status = repo.status()
    expect(status.staged).toEqual([{ path: 'a.txt', change: 'modified' }])
    expect(status.unstaged).toEqual([
      { path: 'a.txt', change: 'modified' },
      { path: 'b.txt', change: 'modified' },
      { path: 'c.txt', change: 'deleted' },
    ])
    repo.add(['.']) // stages the deletion too
    expect(repo.status().staged.map((c) => `${c.change} ${c.path}`)).toEqual([
      'modified a.txt',
      'modified b.txt',
      'deleted c.txt',
    ])
  })

  it('stores each version of a file once, and reuses unchanged trees', () => {
    const { repo, commit } = tempRepo()
    const first = commit('one', { 'lib/a.txt': 'same\n', 'lib/b.txt': 'same\n', 'app/main.txt': '1\n' })
    const second = commit('two', { 'app/main.txt': '2\n' })
    const tree = (oid: string) => repo.objects.readAs(repo.objects.readAs(oid, 'commit').tree, 'tree').entries
    const lib = (oid: string) => tree(oid).find((entry) => entry.name === 'lib')?.oid
    expect(lib(second)).toBe(lib(first)) // the untouched directory is shared
    const blobs = repo.objects.readAs(lib(first) ?? '', 'tree').entries.map((entry) => entry.oid)
    expect(blobs[0]).toBe(blobs[1]) // identical content, one blob
  })

  it('refuses empty commits and commits with unresolved conflicts', () => {
    const { repo, commit } = tempRepo()
    expect(() => repo.commit('nothing')).toThrow('nothing to commit')
    commit('init', { 'a.txt': 'a\n' })
    expect(() => repo.commit('again')).toThrow('nothing to commit')
    expect(repo.commit('allowed', { allowEmpty: true })).toMatch(/^[0-9a-f]{40}$/)
  })

  it('ignores untracked files matching .gitignore, but never tracked ones', () => {
    const { repo, write, commit } = tempRepo()
    commit('init', { 'debug.log': 'tracked before the rule\n' })
    write('.gitignore', '*.log\nbuild/\n/root-only.txt\n!keep.log\ndocs/**/*.tmp\n')
    for (const path of ['new.log', 'keep.log', 'build/out.js', 'root-only.txt', 'sub/root-only.txt', 'docs/a/b/x.tmp']) {
      write(path, 'x\n')
    }
    write('debug.log', 'changed\n')
    const status = repo.status()
    expect(status.untracked).toEqual(['.gitignore', 'keep.log', 'sub/root-only.txt'])
    expect(status.unstaged).toEqual([{ path: 'debug.log', change: 'modified' }])
    expect(() => repo.add(['new.log'])).toThrow('ignored')
  })

  it('rm stops tracking a file, deleting it unless --cached', () => {
    const { repo, commit } = tempRepo()
    commit('init', { 'a.txt': 'a\n', 'b.txt': 'b\n' })
    repo.rm(['a.txt'])
    repo.rm(['b.txt'], { cached: true })
    expect(existsSync(join(repo.root, 'a.txt'))).toBe(false)
    expect(existsSync(join(repo.root, 'b.txt'))).toBe(true)
    const status = repo.status()
    expect(status.staged.map((c) => `${c.change} ${c.path}`)).toEqual(['deleted a.txt', 'deleted b.txt'])
    expect(status.untracked).toEqual(['b.txt'])
  })

  it('opens a repository from a subdirectory', () => {
    const { repo, commit } = tempRepo()
    commit('init', { 'deep/inside/file.txt': 'x\n' })
    expect(Repository.open(join(repo.root, 'deep', 'inside')).root).toBe(repo.root)
  })
})

describe('diff', () => {
  it('shows unstaged, staged and commit-to-commit changes', () => {
    const { repo, write, commit } = tempRepo()
    const first = commit('init', { 'a.txt': 'one\ntwo\n' })
    write('a.txt', 'one\n2\n')
    expect(repo.diff()).toContain('-two\n+2\n')
    expect(repo.diff({ staged: true })).toBe('')
    repo.add(['a.txt'])
    expect(repo.diff()).toBe('')
    expect(repo.diff({ staged: true })).toContain('-two\n+2\n')
    commit('second')
    expect(repo.diff({ from: first, to: 'HEAD' })).toContain('@@ -1,2 +1,2 @@\n one\n-two\n+2\n')
  })
})

describe('history and revisions', () => {
  it('walks history newest first and resolves revision syntax', () => {
    const { repo, commit } = tempRepo()
    const c1 = commit('one', { 'f.txt': '1\n' })
    const c2 = commit('two', { 'f.txt': '2\n' })
    const c3 = commit('three', { 'f.txt': '3\n' })
    expect(repo.log().map((e) => e.commit.message)).toEqual(['three\n', 'two\n', 'one\n'])
    expect(repo.log('HEAD', { maxCount: 2 }).map((e) => e.oid)).toEqual([c3, c2])
    expect(repo.resolve('HEAD~2')).toBe(c1)
    expect(repo.resolve('main^')).toBe(c2)
    expect(repo.resolve('HEAD^0')).toBe(c3)
    expect(repo.resolve(c3.slice(0, 7))).toBe(c3)
    expect(repo.resolve('@~1')).toBe(c2)
    expect(() => repo.resolve('HEAD~3')).toThrow('no such parent')
    expect(() => repo.resolve('nope')).toThrow('unknown revision')
  })

  it('never lists a parent before its child, even when every commit has the same date', () => {
    const { repo, commit } = tempRepo({ now: () => 1_700_000_000_000 })
    commit('root', { 'a.txt': '1\n' })
    repo.checkout('side', { createBranch: true })
    commit('side', { 'b.txt': 'side\n' })
    repo.checkout('main')
    commit('main', { 'a.txt': '2\n' })
    repo.merge('side')
    const log = repo.log()
    const position = new Map(log.map((entry, i) => [entry.oid, i]))
    for (const { oid, commit: c } of log) {
      for (const parent of c.parents) expect(position.get(parent)).toBeGreaterThan(position.get(oid) ?? Infinity)
    }
    expect(log.at(-1)?.commit.message).toBe('root\n')
  })

  it('creates lightweight and annotated tags, and peels them', () => {
    const { repo, commit } = tempRepo()
    const c1 = commit('one', { 'f.txt': '1\n' })
    commit('two', { 'f.txt': '2\n' })
    repo.tag('light', 'HEAD~1')
    const tagOid = repo.tag('v1.0', c1, { message: 'First release' })
    expect(repo.refs.resolve('refs/tags/light')).toBe(c1)
    expect(repo.objects.read(tagOid)).toMatchObject({ type: 'tag', object: c1, tag: 'v1.0', message: 'First release\n' })
    expect(repo.resolve('v1.0')).toBe(tagOid)
    expect(repo.resolve('v1.0^{commit}')).toBe(c1)
    expect(repo.log('v1.0').map((e) => e.oid)).toEqual([c1])
    expect(repo.tags()).toEqual(['light', 'v1.0'])
  })
})

describe('branches and checkout', () => {
  it('a branch is a file holding a commit id; switching rewrites the working tree', () => {
    const { repo, read, commit } = tempRepo()
    commit('init', { 'a.txt': 'main\n', 'only-main.txt': 'x\n' })
    repo.checkout('feature', { createBranch: true })
    expect(repo.currentBranch()).toBe('feature')
    repo.rm(['only-main.txt'])
    commit('on feature', { 'a.txt': 'feature\n', 'new/only-feature.txt': 'y\n' })

    repo.checkout('main')
    expect(read('a.txt')).toBe('main\n')
    expect(existsSync(join(repo.root, 'new'))).toBe(false) // emptied directories are removed
    expect(read('only-main.txt')).toBe('x\n')
    expect(repo.branches()).toEqual([
      { name: 'feature', oid: repo.resolve('feature'), current: false },
      { name: 'main', oid: repo.resolve('main'), current: true },
    ])
  })

  it('carries local changes across a switch when the target does not touch them', () => {
    const { repo, write, read, commit } = tempRepo()
    commit('init', { 'a.txt': 'a\n', 'b.txt': 'b\n' })
    repo.checkout('feature', { createBranch: true })
    commit('feature', { 'a.txt': 'feature\n' })
    repo.checkout('main')
    write('b.txt', 'local edit\n')
    repo.checkout('feature')
    expect(read('b.txt')).toBe('local edit\n')
    expect(repo.status().unstaged).toEqual([{ path: 'b.txt', change: 'modified' }])
  })

  it('refuses to switch when local changes or untracked files would be overwritten', () => {
    const { repo, write, commit } = tempRepo()
    commit('init', { 'a.txt': 'a\n' })
    repo.checkout('feature', { createBranch: true })
    commit('feature', { 'a.txt': 'feature\n', 'added.txt': 'from feature\n' })
    repo.checkout('main')

    write('a.txt', 'unsaved work\n')
    expect(() => repo.checkout('feature')).toThrow('would be overwritten: a.txt')
    write('a.txt', 'a\n')
    write('added.txt', 'untracked, in the way\n')
    expect(() => repo.checkout('feature')).toThrow('would be overwritten: added.txt')
    expect(repo.currentBranch()).toBe('main') // nothing changed
  })

  it('detaches HEAD on a commit', () => {
    const { repo, commit } = tempRepo()
    const c1 = commit('one', { 'f.txt': '1\n' })
    commit('two', { 'f.txt': '2\n' })
    repo.checkout(c1.slice(0, 8))
    expect(repo.currentBranch()).toBeUndefined()
    expect(repo.head()).toBe(c1)
    const c3 = commit('on detached HEAD', { 'f.txt': '3\n' })
    expect(repo.head()).toBe(c3)
    expect(repo.resolve('main')).not.toBe(c3) // no branch moved
  })

  it('deletes branches only when their commits are safe', () => {
    const { repo, commit } = tempRepo()
    commit('init', { 'f.txt': '1\n' })
    repo.branch('merged')
    repo.checkout('unmerged', { createBranch: true })
    commit('work', { 'f.txt': '2\n' })
    expect(() => repo.deleteBranch('unmerged')).toThrow('checked out')
    repo.checkout('main')
    expect(() => repo.deleteBranch('unmerged')).toThrow('not fully merged')
    repo.deleteBranch('unmerged', { force: true })
    repo.deleteBranch('merged')
    expect(repo.branches().map((b) => b.name)).toEqual(['main'])
    expect(() => repo.branch('bad name')).toThrow('not a valid branch name')
  })
})

describe('reset', () => {
  const setup = () => {
    const helpers = tempRepo()
    const c1 = helpers.commit('one', { 'f.txt': '1\n' })
    helpers.commit('two', { 'f.txt': '2\n', 'g.txt': 'new\n' })
    return { ...helpers, c1 }
  }

  it('--soft moves the branch and leaves the changes staged', () => {
    const { repo, read, c1 } = setup()
    repo.reset('HEAD~1', 'soft')
    expect(repo.head()).toBe(c1)
    expect(repo.status().staged.map((c) => `${c.change} ${c.path}`)).toEqual(['modified f.txt', 'added g.txt'])
    expect(read('f.txt')).toBe('2\n')
  })

  it('--mixed also resets the index, leaving the changes in the working tree', () => {
    const { repo, read } = setup()
    repo.reset('HEAD~1')
    expect(repo.status()).toMatchObject({ staged: [], unstaged: [{ path: 'f.txt', change: 'modified' }], untracked: ['g.txt'] })
    expect(read('f.txt')).toBe('2\n')
  })

  it('--hard also resets the working tree', () => {
    const { repo, read, write } = setup()
    write('f.txt', 'uncommitted\n')
    write('untracked.txt', 'kept\n')
    repo.reset('HEAD~1', 'hard')
    expect(read('f.txt')).toBe('1\n')
    expect(existsSync(join(repo.root, 'g.txt'))).toBe(false)
    expect(repo.status()).toMatchObject({ staged: [], unstaged: [], untracked: ['untracked.txt'] })
  })
})

describe('merge', () => {
  it('reports up to date and fast-forwards', () => {
    const { repo, read, commit } = tempRepo()
    commit('init', { 'f.txt': '1\n' })
    repo.checkout('feature', { createBranch: true })
    const tip = commit('feature', { 'f.txt': '2\n' })
    expect(repo.merge('main')).toEqual({ type: 'up-to-date' })
    repo.checkout('main')
    expect(repo.merge('feature')).toEqual({ type: 'fast-forward', oid: tip })
    expect(repo.resolve('main')).toBe(tip)
    expect(read('f.txt')).toBe('2\n')
  })

  it('merges diverged branches into a commit with two parents', () => {
    const { repo, read, commit } = tempRepo()
    commit('init', { 'shared.txt': 'one\ntwo\nthree\nfour\nfive\n', 'main.txt': 'm\n' })
    repo.checkout('feature', { createBranch: true })
    const theirs = commit('feature', { 'shared.txt': 'one\ntwo\nthree\nfour\nFIVE\n', 'feature.txt': 'f\n' })
    repo.checkout('main')
    const ours = commit('main', { 'shared.txt': 'ONE\ntwo\nthree\nfour\nfive\n' })

    const result = repo.merge('feature')
    expect(result.type).toBe('merge')
    const merge = repo.objects.readAs(repo.head() ?? '', 'commit')
    expect(merge.parents).toEqual([ours, theirs])
    expect(merge.message).toBe("Merge branch 'feature'\n")
    expect(read('shared.txt')).toBe('ONE\ntwo\nthree\nfour\nFIVE\n')
    expect(read('feature.txt')).toBe('f\n')
    expect(repo.status()).toMatchObject({ staged: [], unstaged: [], untracked: [] })
    expect(repo.log().map((e) => e.commit.message.trim())).toEqual(["Merge branch 'feature'", 'main', 'feature', 'init'])
  })

  it('stops on a conflict with markers and index stages, then commits after resolution', () => {
    const { repo, read, write, commit } = tempRepo()
    const base = commit('init', { 'f.txt': 'line\n' })
    repo.checkout('feature', { createBranch: true })
    const theirs = commit('feature', { 'f.txt': 'theirs\n' })
    repo.checkout('main')
    const ours = commit('main', { 'f.txt': 'ours\n' })

    expect(repo.merge('feature')).toEqual({ type: 'conflict', conflicts: ['f.txt'] })
    expect(read('f.txt')).toBe('<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> feature\n')
    const stages = repo.readIndex().entries().map((e) => [e.stage, e.oid])
    const blobOf = (oid: string) => repo.objects.readAs(repo.objects.readAs(oid, 'commit').tree, 'tree').entries[0]?.oid
    expect(stages).toEqual([
      [1, blobOf(base)],
      [2, blobOf(ours)],
      [3, blobOf(theirs)],
    ])
    expect(repo.status()).toMatchObject({ conflicted: ['f.txt'], merging: true })
    expect(() => repo.commit('too early')).toThrow('unmerged files: f.txt')
    expect(() => repo.merge('feature')).toThrow('not concluded')

    write('f.txt', 'resolved\n')
    repo.add(['f.txt'])
    const merge = repo.commit("Merge branch 'feature'")
    expect(repo.objects.readAs(merge, 'commit').parents).toEqual([ours, theirs])
    expect(repo.status().merging).toBe(false)
  })

  it('aborts a conflicted merge with reset --hard', () => {
    const { repo, read, commit } = tempRepo()
    commit('init', { 'f.txt': 'line\n' })
    repo.checkout('feature', { createBranch: true })
    commit('feature', { 'f.txt': 'theirs\n' })
    repo.checkout('main')
    const ours = commit('main', { 'f.txt': 'ours\n' })
    repo.merge('feature')
    repo.reset('HEAD', 'hard')
    expect(read('f.txt')).toBe('ours\n')
    expect(repo.head()).toBe(ours)
    expect(repo.status()).toMatchObject({ conflicted: [], merging: false, staged: [], unstaged: [] })
  })

  it('refuses to merge over local changes', () => {
    const { repo, write, commit } = tempRepo()
    commit('init', { 'f.txt': '1\n' })
    repo.branch('feature')
    write('f.txt', 'dirty\n')
    expect(() => repo.merge('feature')).toThrow('local changes')
  })
})

describe('command line', () => {
  it('runs commands and prints like git', () => {
    const { repo, write } = tempRepo()
    // The command line has no options object: the identity comes from .git/config.
    appendFileSync(join(repo.gitDir, 'config'), '[user]\n\tname = Ada Lovelace\n\temail = ada@example.com\n')
    const out: string[] = []
    const git = (...args: string[]) => {
      out.length = 0
      run(args, repo.root, (text) => out.push(text))
      return out.join('\n')
    }
    write('notes.txt', 'hello\n')
    expect(git('status')).toContain('Untracked files:\n\tnotes.txt')
    git('add', 'notes.txt')
    expect(git('status')).toContain('Changes to be committed:\n\tnew file:   notes.txt')
    expect(git('commit', '-m', 'Add notes')).toMatch(/^\[main [0-9a-f]{7}\] Add notes$/)
    expect(git('log', '--oneline')).toMatch(/^[0-9a-f]{7} Add notes$/)
    expect(git('cat-file', '-p', 'HEAD')).toContain('author Ada Lovelace <ada@example.com>')
    expect(git('cat-file', '-t', 'HEAD')).toBe('commit')
    expect(git('switch', '-c', 'topic')).toBe("Switched to branch 'topic'")
    expect(git('branch')).toBe('  main\n* topic')
    expect(git('rev-parse', 'main')).toBe(repo.head())
    expect(git('status')).toContain('nothing to commit, working tree clean')
  })
})
