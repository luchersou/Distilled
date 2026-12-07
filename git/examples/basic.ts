/**
 * A tour of the model, in a temporary directory: commit, look at the raw
 * objects, branch, merge with a conflict, resolve it, and (if `git` is
 * installed) let the real Git check the result.
 * Run it with `npm run example`.
 */
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Repository } from '../src/index.ts'

const dir = mkdtempSync(join(tmpdir(), 'mini-git-example-'))
const repo = Repository.init(dir, { identity: { name: 'Ada Lovelace', email: 'ada@example.com' } })
const write = (path: string, content: string) => writeFileSync(join(dir, path), content)
const title = (text: string) => console.log(`\n── ${text} ${'─'.repeat(Math.max(0, 60 - text.length))}`)

// 1. The first commit.
write('recipe.txt', 'flour\nsugar\neggs\nbutter\n')
repo.add(['.'])
const first = repo.commit('Add recipe')

title('A commit is a small text object pointing at a tree')
const commit = repo.objects.readAs(first, 'commit')
console.log(`commit ${first}\n  tree ${commit.tree}\n  message: ${commit.message.trim()}`)
for (const entry of repo.objects.readAs(commit.tree, 'tree').entries) {
  console.log(`  tree entry: ${entry.mode} ${entry.name} → blob ${entry.oid.slice(0, 7)}`)
}

// 2. Two branches change the same line.
repo.checkout('chocolate', { createBranch: true })
write('recipe.txt', 'flour\nsugar\neggs\nbutter\ncocoa\n')
repo.add(['.'])
repo.commit('Add cocoa')

repo.checkout('main')
write('recipe.txt', 'flour\nbrown sugar\neggs\nbutter\n')
repo.add(['.'])
repo.commit('Use brown sugar')

title('Disjoint changes merge cleanly')
let result = repo.merge('chocolate')
console.log(result.type, '→', readFileSync(join(dir, 'recipe.txt'), 'utf8').trim().split('\n').join(', '))

// 3. A real conflict.
repo.checkout('vegan', { createBranch: true })
write('recipe.txt', 'flour\nbrown sugar\nflax seeds\nbutter\ncocoa\n')
repo.add(['.'])
repo.commit('Replace eggs')
repo.checkout('main')
write('recipe.txt', 'flour\nbrown sugar\nthree eggs\nbutter\ncocoa\n')
repo.add(['.'])
repo.commit('More eggs')

title('Both sides changed the same line: conflict')
result = repo.merge('vegan')
console.log(result)
console.log(readFileSync(join(dir, 'recipe.txt'), 'utf8'))
const stages = repo.readIndex().entries().map((entry) => `stage ${entry.stage}: ${entry.oid.slice(0, 7)}`)
console.log('index:', stages.join(', '), '(base, ours, theirs)')

write('recipe.txt', 'flour\nbrown sugar\nflax seeds or eggs\nbutter\ncocoa\n')
repo.add(['recipe.txt'])
repo.commit("Merge branch 'vegan'")

title('History (newest first)')
for (const { oid, commit: c } of repo.log()) {
  const merge = c.parents.length > 1 ? '  (merge)' : ''
  console.log(`${oid.slice(0, 7)} ${c.message.trim()}${merge}`)
}
console.log(`main~1 is ${repo.resolve('main~1').slice(0, 7)}, main^2 is ${repo.resolve('main^2').slice(0, 7)}`)

title('Asking the real Git')
const git = (...args: string[]) => spawnSync('git', args, { cwd: dir, encoding: 'utf8' })
if (git('--version').status === 0) {
  console.log(git('log', '--oneline', '--graph').stdout.trim())
  const fsck = git('fsck', '--strict')
  console.log(fsck.status === 0 ? 'git fsck --strict: no problems' : fsck.stderr)
} else {
  console.log('git is not installed; skipping')
}

rmSync(dir, { recursive: true, force: true })
