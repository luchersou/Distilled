# Git — conceptual model

A small, readable reimplementation of the core ideas behind
[**Git**](https://github.com/git/git), the distributed version control
system, in TypeScript. It is meant to be studied, not used in production:
about 1,700 lines of code (about 2,400 with comments) that show how the real
tool works. It reads and writes Git's real on-disk formats (loose objects,
refs and the index), so the real `git` can work on a repository the model
created, and the model can work on one Git created.

Original project: **https://github.com/git/git**

## Architecture in one picture

```
working tree ──add──► index (.git/index) ──commit──► objects + refs
  plain files          the next commit, as a          │
                       sorted list of path → blob     │
                       (+ cached stat data)           ▼
                                             .git/objects  (content-addressed, immutable)
                                               blob    file content
                                               tree    directory: mode + name → blob | tree
                                               commit  tree + parents + author + message
                                               tag     annotated tag
                                             .git/refs     (the only mutable part)
                                               refs/heads/main → commit id    a branch is one file
                                               HEAD → "ref: refs/heads/main"

checkout / switch   commit → index → working tree, touching only paths that differ
reset               move the branch; --mixed also the index; --hard also the files
merge               merge base + ours + theirs → 3-way merge (by id, then line by line)
```

| Concept | Where |
| --- | --- |
| Objects, their byte format, SHA-1 ids, the loose-object store | [src/objects.ts](src/objects.ts) |
| Refs, symbolic `HEAD`, lock files, packed refs | [src/refs.ts](src/refs.ts) |
| The index: binary format, stat cache, conflict stages | [src/staging-index.ts](src/staging-index.ts) |
| The working tree and `.gitignore` rules | [src/worktree.ts](src/worktree.ts) |
| Index ↔ tree conversion | [src/trees.ts](src/trees.ts) |
| Myers diff and the unified format | [src/diff.ts](src/diff.ts) |
| Merge bases, diff3 line merging, tree merging | [src/merge.ts](src/merge.ts) |
| Revision syntax (`main~2`, `HEAD^2`, `a1b2c3d`, `v1^{commit}`) | [src/revision.ts](src/revision.ts) |
| `.git/config` | [src/config.ts](src/config.ts) |
| The commands: add, commit, status, diff, log, branch, tag, checkout, reset, merge | [src/repository.ts](src/repository.ts) |
| Command-line front end | [src/main.ts](src/main.ts) |

## Getting started

Requires **Node.js 22.18+**, so that `.ts` files run directly. There are no
runtime dependencies. The real `git` is optional: the interoperability tests
are skipped without it.

```bash
npm install
npm test          # unit tests + interoperability tests against the real git
npm run typecheck # tsc --noEmit
npm run example   # commits, merges, a conflict, then asks the real git to check it all
```

## API

### Using it from code

```ts
import { Repository } from './src/index.ts'

const repo = Repository.init('my-project', {
  identity: { name: 'Ada Lovelace', email: 'ada@example.com' },
})

// …write some files…
repo.add(['.'])
const oid = repo.commit('First commit')

repo.checkout('feature', { createBranch: true })
// …edit, add, commit…
repo.checkout('main')
const result = repo.merge('feature') // up-to-date | fast-forward | merge | conflict
```

| Method | Like | Description |
| --- | --- | --- |
| `Repository.init(dir, options?)` | `git init` | Creates `.git` with an unborn `main` branch (`initialBranch` changes it). |
| `Repository.open(dir?, options?)` | | Finds the repository containing `dir`, walking up to a `.git` directory. |
| `add(paths)` | `git add` | Stages files. A directory, or `.`, stages everything under it, deletions included. |
| `rm(paths, { cached? })` | `git rm` | Stops tracking files, and deletes them unless `cached`. |
| `commit(message, { allowEmpty? })` | `git commit` | Turns the index into trees and a commit, then moves the current branch. Refuses an empty commit or one with unresolved conflicts. |
| `status()` | `git status` | `{ branch, head, staged, unstaged, untracked, conflicted, merging }` |
| `diff({ staged?, from?, to? })` | `git diff` | Working tree vs index, index vs `HEAD` (`staged`), or between two commits. |
| `log(revision?, { maxCount? })` | `git log` | Commits newest first, never a parent before its child. |
| `branch(name, start?)` / `deleteBranch(name, { force? })` / `branches()` | `git branch` | Deleting refuses the current branch, and unmerged commits unless `force`. |
| `tag(name, revision?, { message? })` / `tags()` | `git tag` | Lightweight, or annotated when given a message. |
| `checkout(target, { createBranch? })` | `git switch` / `git checkout` | A branch name switches branches. Any other revision detaches `HEAD`. |
| `reset(revision?, 'soft' \| 'mixed' \| 'hard')` | `git reset` | Moves the current branch. `mixed` also resets the index, and `hard` also the working tree. |
| `merge(revision, { message? })` | `git merge` | Fast-forward or three-way merge. On conflict, writes markers and index stages and stops. |
| `resolve(revision)` | `git rev-parse` | Revision → object id. |
| `readObject(revision)` | `git cat-file` | Reads any object. |

| Option | Default | Meaning |
| --- | --- | --- |
| `identity` | `user.name` / `user.email` from `.git/config` | Author and committer. |
| `now` | `Date.now` | The clock, in ms. Tests fix it so commit ids are reproducible. |
| `timezone` | the local one | Written in signatures, such as `+0000`. |

**Paths** are relative to the repository root and use `/`. **Revisions**
accept a ref (`main`, `v1.0`, `refs/heads/main`, `HEAD`, `@`), a full or
abbreviated id (4+ characters), and the suffixes `~n`, `^`, `^n` and
`^{commit}` / `^{tree}`. A short name is looked up in Git's order: `.git/<name>`,
`refs/<name>`, `refs/tags/`, `refs/heads/`, `refs/remotes/`.

### From the command line

```bash
alias mini-git="node $PWD/src/main.ts"
cd /some/empty/dir
mini-git init
mini-git add .
mini-git commit -m "First commit"
mini-git switch -c feature
mini-git log --oneline
```

The commands are `init`, `add`, `rm [--cached]`, `commit -m [--allow-empty]`,
`status`, `diff [--staged] [<from> [<to>]]`, `log [--oneline] [-n N]`,
`branch [-d|-D]`, `switch [-c]`, `checkout`, `merge`,
`reset [--soft|--mixed|--hard]`, `tag [-m]`, `cat-file -p|-t`,
`hash-object [-w]` and `rev-parse`. The identity comes from `.git/config`
(`git config user.name …` works, since it is the same file).

### Building blocks

These can be used on their own:

| Export | What it shows |
| --- | --- |
| `ObjectStore` | `write` (idempotent, by content), `read`, `readAs`, `findByPrefix` |
| `serialize` / `parse` / `hashObject` / `idOf` | The exact bytes behind every id |
| `RefStore` | `resolve` through symbolic refs, `update` under a lock, `list` (loose + packed) |
| `Index` | `read` / `write` in Git's format, `set` (stage 0 clears conflict stages), `conflicts` |
| `writeTree` / `flattenTree` | Flat path list ↔ nested trees |
| `diffLines` / `formatHunks` / `formatFileDiff` | Myers diff and `git diff` output |
| `merge3` / `mergeTrees` / `mergeBases` | Three-way merging at both levels |
| `IgnoreRules` | `.gitignore` matching |

## Behaviors that match Git

- **Same ids:** the same files, message, author and date give the same commit id as real Git. A test checks it.
- **Same files on disk:** `git fsck --strict` accepts the model's repositories. Real Git reads its index, and finishes a merge the model left conflicted.
- **Storage:** unchanged content is never stored twice. A commit writes only the trees on the path from each changed file to the root.
- **Status is cheap:** `status` hashes only files whose size or mtime changed, plus "racily clean" ones, modified in the same instant the index was written.
- **Checkout keeps your work:** it carries local changes over when the target does not touch those files. If a modified or untracked file would be overwritten, it refuses and writes nothing.
- **Conflicts:** a conflicted file has index stages 1, 2 and 3 (base, ours, theirs) and markers in the working tree. `add` resolves it, `commit` uses `MERGE_HEAD` as the second parent, and `reset --hard` aborts the merge.
- **Ignored files:** `.gitignore` applies only to untracked files.

## What this model leaves out

This model covers only the core of Git. It does not include:

- pack files and delta compression, `gc`, and writing `packed-refs` (the model reads them)
- remotes: `clone`, `fetch`, `push`, `pull` and the transfer protocols
- `rebase`, `cherry-pick`, `revert`, `stash`, `bisect`, `blame`, worktrees and submodules
- the reflog, hooks, signed commits, `.gitattributes`, line-ending conversion and the SHA-256 object format
- rename detection, recursive merge bases (criss-cross histories use one of the bases), directory/file conflicts and merge strategies
- the patience and histogram diff algorithms, and Myers' linear-space refinement
- symlinks and submodule entries in the working tree, nested `.gitignore` files, the global config and the index extensions (they are skipped when read)

## Tests

| File | What it proves |
| --- | --- |
| [test/plumbing.test.ts](test/plumbing.test.ts) | Ids match Git, tree sort order, object round trips, loose objects, refs and locks, packed refs, ref names, the index format and its checksum, conflict stages |
| [test/diff-merge.test.ts](test/diff-merge.test.ts) | Shortest edit scripts, unified hunks, merge3 (clean, identical, conflicting), tree merges, merge bases (criss-cross included) |
| [test/repository.test.ts](test/repository.test.ts) | add / commit / status, `.gitignore`, rm, diff, log order, revisions, tags, checkout safety, detached `HEAD`, reset modes, every kind of merge, the CLI |
| [test/interop.test.ts](test/interop.test.ts) | Against the real `git`: `fsck`, identical commit ids and diffs, reading a Git-made repository with packed refs, conflict stages Git understands |
