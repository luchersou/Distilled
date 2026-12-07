/**
 * The model uses Git's real on-disk formats, so the real `git` is the best
 * judge. These tests are skipped when `git` is not installed.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Repository } from '../src/index.ts'
import { EPOCH, git, hasGit, IDENTITY, tempDir, tempRepo } from './helpers.ts'

describe.skipIf(!hasGit)('interoperability with real Git', () => {
  it('real Git accepts a repository built by the model', () => {
    const { repo, write, commit } = tempRepo()
    commit('init', { 'README.md': '# Demo\n', 'src/a.ts': 'a\n', 'src/deep/b.ts': 'b\n' })
    repo.checkout('feature', { createBranch: true })
    commit('feature', { 'src/a.ts': 'a\nfeature\n' })
    repo.checkout('main')
    commit('main', { 'README.md': '# Demo!\n' })
    repo.merge('feature')
    repo.tag('v1', 'HEAD', { message: 'Release' })
    write('README.md', 'local edit\n')

    git(repo.root, ['fsck', '--strict', '--no-dangling'])
    expect(git(repo.root, ['log', '--format=%H']).trim().split('\n')).toEqual(repo.log().map((e) => e.oid))
    expect(git(repo.root, ['rev-parse', 'v1^{commit}']).trim()).toBe(repo.head())
    // Real Git reads the model's index: only the local edit shows up.
    expect(git(repo.root, ['status', '--porcelain'])).toBe(' M README.md\n')
    // And it prints the same diff.
    expect(git(repo.root, ['diff'])).toBe(repo.diff())
  })

  it('produces the same commit ids as real Git for the same history', () => {
    const files = { 'hello.txt': 'hello\n', 'dir/nested.txt': 'nested\n', 'dir.txt': 'sorts before dir/\n' }
    const model = tempRepo({ now: () => EPOCH * 1000 })
    const ours = model.commit('Same commit', files)

    const dir = tempDir()
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true })
      writeFileSync(join(dir, path), content)
    }
    const date = `${EPOCH} +0000`
    const env = { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date }
    git(dir, ['init', '-q', '-b', 'main'])
    git(dir, ['add', '.'])
    git(dir, ['commit', '-q', '-m', 'Same commit'], env)
    expect(git(dir, ['rev-parse', 'HEAD']).trim()).toBe(ours)
  })

  it('the model reads a repository built by real Git, packed refs and index extensions included', () => {
    const dir = tempDir()
    git(dir, ['init', '-q', '-b', 'main'])
    writeFileSync(join(dir, 'a.txt'), 'one\n')
    git(dir, ['add', '.'])
    git(dir, ['commit', '-q', '-m', 'first'])
    writeFileSync(join(dir, 'a.txt'), 'two\n')
    git(dir, ['commit', '-q', '-am', 'second'])
    git(dir, ['tag', '-a', 'v1', '-m', 'tagged'])
    git(dir, ['branch', 'other', 'HEAD~1'])
    git(dir, ['pack-refs', '--all']) // branches and tags move into packed-refs

    const repo = Repository.open(dir, { identity: IDENTITY })
    expect(repo.log().map((e) => e.commit.message)).toEqual(['second\n', 'first\n'])
    expect(repo.resolve('other')).toBe(git(dir, ['rev-parse', 'HEAD~1']).trim())
    expect(repo.resolve('v1^{commit}')).toBe(repo.head())
    expect(repo.status()).toMatchObject({ branch: 'main', staged: [], unstaged: [], untracked: [] })

    // Keep working in the same repository with the model.
    repo.checkout('other')
    expect(repo.workTree.read('a.txt').toString()).toBe('one\n')
    expect(git(dir, ['status', '--porcelain', '--branch'])).toBe('## other\n')
  })

  it('real Git sees the conflict stages the model leaves after a failed merge', () => {
    const { repo, commit } = tempRepo()
    commit('init', { 'f.txt': 'base\n' })
    repo.checkout('feature', { createBranch: true })
    commit('feature', { 'f.txt': 'theirs\n' })
    repo.checkout('main')
    commit('main', { 'f.txt': 'ours\n' })
    repo.merge('feature')

    const stages = git(repo.root, ['ls-files', '--unmerged'])
      .trim()
      .split('\n')
      .map((line) => line.split(/\s+/)[2])
    expect(stages).toEqual(['1', '2', '3'])
    expect(git(repo.root, ['status', '--porcelain'])).toBe('UU f.txt\n')
    // Finishing the merge with real Git works, because MERGE_HEAD is where Git expects it.
    writeFileSync(join(repo.root, 'f.txt'), 'resolved\n')
    git(repo.root, ['add', 'f.txt'])
    git(repo.root, ['commit', '-q', '--no-edit'])
    expect(repo.objects.readAs(repo.head() ?? '', 'commit').parents).toHaveLength(2)
  })
})
