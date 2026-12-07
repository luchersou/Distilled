/**
 * A command-line front end, so the model can be used like `git`:
 *
 *   node path/to/src/main.ts init
 *   node path/to/src/main.ts add .
 *   node path/to/src/main.ts commit -m "First commit"
 *
 * It only parses arguments and prints. Every command is one call into
 * `Repository`.
 */
import { readFileSync } from 'node:fs'
import { relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { formatSignature, hashObject, type GitObject } from './objects.ts'
import { Repository, type FileChange } from './repository.ts'

const USAGE = `usage: mini-git <command> [<args>]

  init [dir]                      create an empty repository
  add <path>...                   stage files (a directory or . stages everything in it)
  rm [--cached] <path>...         stop tracking files
  commit -m <message>             record the index as a new commit
  status                          show staged, unstaged, untracked and conflicted files
  diff [--staged] [<from> <to>]   show changes
  log [--oneline] [-n <count>] [<revision>]
  branch [-d|-D <name>] [<name> [<start>]]
  switch [-c] <branch>            switch branches (-c creates the branch first)
  checkout <revision>             check out a commit (detached HEAD) or a branch
  merge <revision>                merge another branch into the current one
  reset [--soft|--mixed|--hard] [<revision>]
  tag [-m <message>] [<name> [<revision>]]
  cat-file (-p|-t) <revision>     print an object or its type
  hash-object [-w] <file>         compute (and with -w, store) a file's blob id
  rev-parse <revision>            print the id a revision resolves to`

export function run(argv: string[], cwd = process.cwd(), print = (text: string) => console.log(text)): void {
  const [command, ...args] = argv
  const flag = (name: string): boolean => {
    const i = args.indexOf(name)
    if (i !== -1) args.splice(i, 1)
    return i !== -1
  }
  const option = (name: string): string | undefined => {
    const i = args.indexOf(name)
    if (i === -1) return undefined
    const [, value] = args.splice(i, 2)
    if (value === undefined) throw new Error(`option ${name} needs a value`)
    return value
  }
  const open = () => Repository.open(cwd)
  // Paths on the command line are relative to cwd; the repository wants them relative to its root.
  const paths = (repo: Repository) => args.map((path) => relative(repo.root, resolve(cwd, path)) || '.')

  switch (command) {
    case 'init': {
      const repo = Repository.init(resolve(cwd, args[0] ?? '.'))
      print(`Initialized empty Git repository in ${repo.gitDir}`)
      return
    }
    case 'add': {
      const repo = open()
      repo.add(paths(repo))
      return
    }
    case 'rm': {
      const repo = open()
      const cached = flag('--cached')
      repo.rm(paths(repo), { cached })
      return
    }
    case 'commit': {
      const repo = open()
      const message = option('-m')
      if (!message) throw new Error('please supply the message using -m')
      const oid = repo.commit(message, { allowEmpty: flag('--allow-empty') })
      const firstLine = message.split('\n')[0]
      print(`[${repo.currentBranch() ?? 'detached HEAD'} ${oid.slice(0, 7)}] ${firstLine}`)
      return
    }
    case 'status':
      return print(formatStatus(open()))
    case 'diff': {
      const repo = open()
      const staged = flag('--staged') || flag('--cached')
      const [from, to] = args
      const text = repo.diff(from === undefined ? { staged } : to === undefined ? { from } : { from, to })
      if (text) print(text.trimEnd())
      return
    }
    case 'log': {
      const repo = open()
      const oneline = flag('--oneline')
      const count = option('-n')
      const entries = repo.log(args[0] ?? 'HEAD', count === undefined ? {} : { maxCount: Number(count) })
      for (const { oid, commit } of entries) {
        if (oneline) {
          print(`${oid.slice(0, 7)} ${commit.message.split('\n')[0]}`)
          continue
        }
        print(`commit ${oid}`)
        if (commit.parents.length > 1) print(`Merge: ${commit.parents.map((p) => p.slice(0, 7)).join(' ')}`)
        print(`Author: ${commit.author.name} <${commit.author.email}>`)
        print(`Date:   ${new Date(commit.author.timestamp * 1000).toUTCString()} ${commit.author.timezone}`)
        print(`\n${commit.message.trimEnd().replace(/^/gm, '    ')}\n`)
      }
      return
    }
    case 'branch': {
      const repo = open()
      const toDelete = option('-d')
      const toForceDelete = option('-D')
      if (toDelete || toForceDelete) {
        repo.deleteBranch((toDelete ?? toForceDelete) as string, { force: toForceDelete !== undefined })
        return
      }
      if (args[0]) {
        repo.branch(args[0], args[1])
        return
      }
      for (const branch of repo.branches()) print(`${branch.current ? '*' : ' '} ${branch.name}`)
      return
    }
    case 'switch':
    case 'checkout': {
      const repo = open()
      const create = flag('-c') || flag('-b')
      const target = args[0]
      if (!target) throw new Error(`${command}: missing branch or revision`)
      repo.checkout(target, { createBranch: create })
      const branch = repo.currentBranch()
      print(branch ? `Switched to branch '${branch}'` : `HEAD is now at ${repo.head()?.slice(0, 7)} (detached)`)
      return
    }
    case 'merge': {
      const repo = open()
      const target = args[0]
      if (!target) throw new Error('merge: missing revision')
      const result = repo.merge(target)
      if (result.type === 'up-to-date') print('Already up to date.')
      else if (result.type === 'fast-forward') print(`Fast-forward to ${result.oid.slice(0, 7)}`)
      else if (result.type === 'merge') print(`Merge made, commit ${result.oid.slice(0, 7)}`)
      else {
        for (const path of result.conflicts) print(`CONFLICT: merge conflict in ${path}`)
        print('Automatic merge failed; fix conflicts and then commit the result.')
      }
      return
    }
    case 'reset': {
      const repo = open()
      const mode = flag('--soft') ? 'soft' : flag('--hard') ? 'hard' : (flag('--mixed'), 'mixed')
      repo.reset(args[0] ?? 'HEAD', mode)
      if (mode === 'hard') print(`HEAD is now at ${repo.head()?.slice(0, 7)}`)
      return
    }
    case 'tag': {
      const repo = open()
      const message = option('-m')
      if (!args[0]) return repo.tags().forEach((name) => print(name))
      repo.tag(args[0], args[1], message === undefined ? {} : { message })
      return
    }
    case 'cat-file': {
      const repo = open()
      const typeOnly = flag('-t')
      flag('-p')
      const { object } = repo.readObject(args[0] ?? 'HEAD')
      print(typeOnly ? object.type : prettyObject(object))
      return
    }
    case 'hash-object': {
      const write = flag('-w')
      const content = readFileSync(resolve(cwd, args[0] ?? ''))
      print(write ? open().objects.write({ type: 'blob', content }) : hashObject('blob', content))
      return
    }
    case 'rev-parse':
      return print(open().resolve(args[0] ?? 'HEAD'))
    default:
      print(USAGE)
  }
}

function prettyObject(object: GitObject): string {
  switch (object.type) {
    case 'blob':
      return object.content.toString('utf8').replace(/\n$/, '')
    case 'tree':
      return object.entries
        .map((e) => `${e.mode.padStart(6, '0')} ${e.mode === '40000' ? 'tree' : 'blob'} ${e.oid}\t${e.name}`)
        .join('\n')
    case 'commit':
      return [
        `tree ${object.tree}`,
        ...object.parents.map((p) => `parent ${p}`),
        `author ${formatSignature(object.author)}`,
        `committer ${formatSignature(object.committer)}`,
        '',
        object.message.replace(/\n$/, ''),
      ].join('\n')
    case 'tag':
      return [
        `object ${object.object}`,
        `type ${object.objectType}`,
        `tag ${object.tag}`,
        `tagger ${formatSignature(object.tagger)}`,
        '',
        object.message.replace(/\n$/, ''),
      ].join('\n')
  }
}

/** Like `git status`, in its long format (without the hints). */
function formatStatus(repo: Repository): string {
  const status = repo.status()
  const lines = [status.branch ? `On branch ${status.branch}` : `HEAD detached at ${status.head?.slice(0, 7)}`]
  if (!status.head) lines.push('', 'No commits yet')
  if (status.merging) lines.push('', 'You have unmerged paths.')
  const section = (title: string, items: string[]) => {
    if (items.length > 0) lines.push('', `${title}:`, ...items.map((item) => `\t${item}`))
  }
  const describe = (change: FileChange) => {
    const label = change.change === 'added' ? 'new file' : change.change
    return `${label}:`.padEnd(12) + change.path
  }
  section('Changes to be committed', status.staged.map(describe))
  section('Unmerged paths', status.conflicted.map((path) => `both modified: ${path}`))
  section('Changes not staged for commit', status.unstaged.map(describe))
  section('Untracked files', status.untracked)
  if (status.staged.length + status.unstaged.length + status.untracked.length + status.conflicted.length === 0) {
    lines.push('', 'nothing to commit, working tree clean')
  }
  return lines.join('\n')
}

// Run only when executed directly, not when imported (the tests import `run`).
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    run(process.argv.slice(2))
  } catch (error) {
    console.error(`fatal: ${(error as Error).message}`)
    process.exitCode = 128
  }
}
