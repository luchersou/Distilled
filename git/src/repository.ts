/**
 * The repository: Git's everyday commands ("porcelain") on top of the
 * building blocks ("plumbing": objects, refs, the index).
 *
 * Nearly every command is a move between the three trees:
 *
 *   add       working tree → index        (write blobs, update entries)
 *   commit    index → HEAD                (write trees + a commit, move the branch)
 *   checkout  commit → index → working tree, then move HEAD
 *   reset     move the branch; --mixed also resets the index; --hard also the files
 *   status    compare HEAD ↔ index (staged) and index ↔ working tree (unstaged)
 *   merge     three snapshots in, one out (see merge.ts)
 */
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { defaultConfig, readConfig } from './config.ts'
import { formatFileDiff, type DiffSide } from './diff.ts'
import { ancestors, isAncestor, mergeBases, mergeTrees } from './merge.ts'
import {
  formatTimezone,
  hashObject,
  ObjectStore,
  type Commit,
  type GitObject,
  type ObjectId,
  type Signature,
} from './objects.ts'
import { isValidRefName, RefStore, shortName } from './refs.ts'
import { expandRef, peelTo, resolveRevision } from './revision.ts'
import { EMPTY_STAT, Index, statDataFrom, statMatches, type IndexEntry, type Stage } from './staging-index.ts'
import { commitSnapshot, sameEntry, writeTree, type FlatEntry, type FlatTree } from './trees.ts'
import { WorkTree } from './worktree.ts'

export interface Identity {
  readonly name: string
  readonly email: string
}

export interface RepositoryOptions {
  /** Author and committer. Falls back to `user.name`/`user.email` in `.git/config`. */
  readonly identity?: Identity
  /** The clock, in ms. Tests pass a fixed one, so commit ids are reproducible. */
  readonly now?: () => number
  /** Such as `+0000`. Defaults to the local timezone. */
  readonly timezone?: string
}

export interface FileChange {
  readonly path: string
  readonly change: 'added' | 'modified' | 'deleted'
}

export interface Status {
  /** The current branch, or undefined when HEAD is detached. */
  readonly branch: string | undefined
  readonly head: ObjectId | undefined
  /** HEAD → index: what `git commit` would record. */
  readonly staged: FileChange[]
  /** Index → working tree: what `git add` would stage. */
  readonly unstaged: FileChange[]
  readonly untracked: string[]
  readonly conflicted: string[]
  readonly merging: boolean
}

export interface LogEntry {
  readonly oid: ObjectId
  readonly commit: Commit
}

export type MergeResult =
  | { readonly type: 'up-to-date' }
  | { readonly type: 'fast-forward'; readonly oid: ObjectId }
  | { readonly type: 'merge'; readonly oid: ObjectId }
  | { readonly type: 'conflict'; readonly conflicts: string[] }

export type ResetMode = 'soft' | 'mixed' | 'hard'

export class Repository {
  readonly root: string
  readonly gitDir: string
  readonly objects: ObjectStore
  readonly refs: RefStore
  readonly workTree: WorkTree
  readonly #options: RepositoryOptions

  private constructor(root: string, options: RepositoryOptions) {
    this.root = root
    this.gitDir = join(root, '.git')
    this.objects = new ObjectStore(this.gitDir)
    this.refs = new RefStore(this.gitDir)
    this.workTree = new WorkTree(root)
    this.#options = options
  }

  /** `git init`: a repository is just this directory layout. */
  static init(dir: string, options: RepositoryOptions & { initialBranch?: string } = {}): Repository {
    const root = resolve(dir)
    const gitDir = join(root, '.git')
    if (!existsSync(join(gitDir, 'HEAD'))) {
      for (const sub of ['objects', 'refs/heads', 'refs/tags']) mkdirSync(join(gitDir, sub), { recursive: true })
      writeFileSync(join(gitDir, 'config'), defaultConfig())
      // HEAD points at a branch that does not exist yet: an "unborn" branch.
      // The first commit creates it.
      new RefStore(gitDir).setSymbolic('HEAD', `refs/heads/${options.initialBranch ?? 'main'}`)
    }
    return new Repository(root, options)
  }

  /** Finds the repository containing `dir` by walking up to a `.git` directory. */
  static open(dir = '.', options: RepositoryOptions = {}): Repository {
    for (let current = resolve(dir); ; current = dirname(current)) {
      const gitDir = join(current, '.git')
      if (existsSync(gitDir) && statSync(gitDir).isDirectory()) return new Repository(current, options)
      if (dirname(current) === current) throw new Error('not a git repository (or any of the parent directories)')
    }
  }

  // -------------------------------------------------------------------------
  // Reading the three trees
  // -------------------------------------------------------------------------

  /** The commit HEAD points at, or undefined before the first commit. */
  head(): ObjectId | undefined {
    return this.refs.resolve('HEAD')
  }

  currentBranch(): string | undefined {
    const target = this.refs.symbolicTarget('HEAD')
    return target ? shortName(target) : undefined
  }

  readIndex(): Index {
    return Index.read(join(this.gitDir, 'index'))
  }

  #writeIndex(index: Index): void {
    index.write(join(this.gitDir, 'index'))
  }

  /** Any revision (`main~2`, `v1.0`, `a1b2c3d`…) → object id. */
  resolve(revision: string): ObjectId {
    return resolveRevision(this.objects, this.refs, revision)
  }

  #resolveCommit(revision: string): ObjectId {
    return peelTo(this.objects, this.resolve(revision), 'commit')
  }

  /** A stage 0 entry for a working tree file, writing its blob. */
  #stageFile(path: string): IndexEntry {
    const oid = this.objects.write({ type: 'blob', content: this.workTree.read(path) })
    return { path, oid, mode: this.workTree.mode(path), stage: 0, stat: statDataFrom(this.workTree.stat(path)) }
  }

  /**
   * Has the working tree file changed since the entry was staged? The stat
   * check settles most files without reading them. A file whose mtime is
   * not older than the index file itself is "racily clean": it may have
   * been modified within the same clock tick after being staged, so it is
   * hashed anyway.
   */
  #isModified(entry: IndexEntry, index: Index): boolean {
    const stat = this.workTree.stat(entry.path)
    const mtimeNs = stat.mtimeNs
    if (statMatches(entry, statDataFrom(stat)) && mtimeNs < index.writtenAtNs) return false
    const oid = hashObject('blob', this.workTree.read(entry.path))
    return oid !== entry.oid || (process.platform !== 'win32' && this.workTree.mode(entry.path) !== entry.mode)
  }

  // -------------------------------------------------------------------------
  // add, rm, commit
  // -------------------------------------------------------------------------

  /**
   * `git add <paths>`: puts the current content of each file in the index.
   * A directory (or `.`) adds everything under it, including deletions of
   * tracked files that are gone from the working tree.
   */
  add(paths: readonly string[]): void {
    const index = this.readIndex()
    for (const pathspec of paths) {
      const prefix = normalizePathspec(pathspec)
      const tracked = [...index.tracked().keys(), ...index.conflicts()].filter((path) => underPath(path, prefix))
      const files = this.workTree.exists(prefix) ? [prefix] : this.workTree.list(prefix)
      if (files.length === 0 && tracked.length === 0) throw new Error(`pathspec '${pathspec}' did not match any files`)
      if (files.length === 1 && files[0] === prefix && !index.get(prefix) && this.workTree.isIgnored(prefix)) {
        throw new Error(`the path '${prefix}' is ignored by one of your .gitignore files`)
      }
      for (const path of files) {
        const entry = index.get(path)
        // Unchanged since it was staged: skip the read and the hash.
        if (entry && index.conflicts().indexOf(path) === -1 && !this.#isModified(entry, index)) continue
        index.set(this.#stageFile(path))
      }
      for (const path of tracked) if (!this.workTree.exists(path)) index.remove(path)
    }
    this.#writeIndex(index)
  }

  /** `git rm [--cached] <paths>`: stops tracking files (and deletes them, unless cached). */
  rm(paths: readonly string[], options: { cached?: boolean } = {}): void {
    const index = this.readIndex()
    for (const pathspec of paths) {
      const prefix = normalizePathspec(pathspec)
      const matched = [...index.tracked().keys()].filter((path) => underPath(path, prefix))
      if (matched.length === 0) throw new Error(`pathspec '${pathspec}' did not match any tracked files`)
      for (const path of matched) {
        index.remove(path)
        if (!options.cached) this.workTree.remove(path)
      }
    }
    this.#writeIndex(index)
  }

  /**
   * `git commit`: the index becomes a tree, the tree becomes a commit whose
   * parent is HEAD, and the current branch moves to it. If a merge is in
   * progress, the merged commit (`MERGE_HEAD`) becomes the second parent.
   */
  commit(message: string, options: { allowEmpty?: boolean } = {}): ObjectId {
    const index = this.readIndex()
    const conflicts = index.conflicts()
    if (conflicts.length > 0) {
      throw new Error(`cannot commit, you have unmerged files: ${conflicts.join(', ')} (fix them, then 'git add')`)
    }
    const tree = writeTree(this.objects, [...index.tracked()].map(([path, entry]) => [path, toFlat(entry)]))
    const head = this.head()
    const mergeHead = this.#readMergeHead()
    if (!options.allowEmpty && !mergeHead) {
      const unchanged = head ? this.objects.readAs(head, 'commit').tree === tree : index.tracked().size === 0
      if (unchanged) throw new Error('nothing to commit')
    }
    const parents = [head, mergeHead].filter((oid): oid is ObjectId => oid !== undefined)
    const oid = this.#writeCommit(tree, parents, message)
    this.refs.update('HEAD', oid) // moves the branch HEAD points to (or HEAD itself, if detached)
    this.#clearMergeState()
    return oid
  }

  #writeCommit(tree: ObjectId, parents: ObjectId[], message: string): ObjectId {
    const signature = this.#signature()
    // Git normalizes the message to end with exactly one newline.
    const text = `${message.replace(/\s+$/, '')}\n`
    return this.objects.write({ type: 'commit', tree, parents, author: signature, committer: signature, message: text })
  }

  #signature(): Signature {
    const config = readConfig(join(this.gitDir, 'config'))
    const name = this.#options.identity?.name ?? config.get('user.name') ?? process.env.GIT_AUTHOR_NAME
    const email = this.#options.identity?.email ?? config.get('user.email') ?? process.env.GIT_AUTHOR_EMAIL
    if (!name || !email) throw new Error('please tell me who you are: set user.name and user.email')
    const ms = this.#options.now?.() ?? Date.now()
    const timezone = this.#options.timezone ?? formatTimezone(new Date(ms).getTimezoneOffset())
    return { name, email, timestamp: Math.floor(ms / 1000), timezone }
  }

  // -------------------------------------------------------------------------
  // status and diff
  // -------------------------------------------------------------------------

  status(): Status {
    const index = this.readIndex()
    const tracked = index.tracked()
    const head = this.head()
    const snapshot = commitSnapshot(this.objects, head)
    const conflicted = index.conflicts()

    const staged: FileChange[] = []
    for (const path of sortedUnion(snapshot.keys(), tracked.keys())) {
      const before = snapshot.get(path)
      const entry = tracked.get(path)
      if (!entry && conflicted.includes(path)) continue
      if (!sameEntry(before, entry && toFlat(entry))) {
        staged.push({ path, change: !before ? 'added' : !entry ? 'deleted' : 'modified' })
      }
    }

    const unstaged: FileChange[] = []
    for (const entry of tracked.values()) {
      if (!this.workTree.exists(entry.path)) unstaged.push({ path: entry.path, change: 'deleted' })
      else if (this.#isModified(entry, index)) unstaged.push({ path: entry.path, change: 'modified' })
    }

    const known = new Set(index.entries().map((entry) => entry.path))
    const untracked = this.workTree.list().filter((path) => !known.has(path))
    return {
      branch: this.currentBranch(),
      head,
      staged,
      unstaged,
      untracked,
      conflicted,
      merging: this.#readMergeHead() !== undefined,
    }
  }

  /**
   * `git diff`: working tree vs index. `{ staged: true }`: index vs HEAD.
   * `{ from, to }`: between two commits.
   */
  diff(options: { staged?: boolean; from?: string; to?: string } = {}): string {
    const blob = (entry: FlatEntry | undefined): DiffSide | undefined =>
      entry && { ...entry, content: this.objects.readAs(entry.oid, 'blob').content }

    if (options.from !== undefined) {
      const before = commitSnapshot(this.objects, this.#resolveCommit(options.from))
      const after = commitSnapshot(this.objects, this.#resolveCommit(options.to ?? 'HEAD'))
      const paths = sortedUnion(before.keys(), after.keys())
      return diffSnapshots(paths, (p) => blob(before.get(p)), (p) => blob(after.get(p)))
    }

    const index = this.readIndex()
    const tracked = new Map([...index.tracked()].map(([path, entry]) => [path, toFlat(entry)]))
    if (options.staged) {
      const head = commitSnapshot(this.objects, this.head())
      const paths = sortedUnion(head.keys(), tracked.keys())
      return diffSnapshots(paths, (p) => blob(head.get(p)), (p) => blob(tracked.get(p)))
    }
    const changed = [...index.tracked().values()].filter(
      (entry) => !this.workTree.exists(entry.path) || this.#isModified(entry, index),
    )
    return diffSnapshots(
      changed.map((entry) => entry.path),
      (path) => blob(tracked.get(path)),
      (path) => {
        if (!this.workTree.exists(path)) return undefined
        const content = this.workTree.read(path)
        return { mode: this.workTree.mode(path), oid: hashObject('blob', content), content }
      },
    )
  }

  // -------------------------------------------------------------------------
  // History
  // -------------------------------------------------------------------------

  /**
   * `git log` (in `--date-order`): newest first, but never a parent before
   * its child, even when clocks disagree or two commits share a timestamp.
   * History is a graph, not a list: after a merge both branches are walked,
   * and the commits they share are shown once.
   *
   * 1. Collect the commits reachable from the start and count, for each one,
   *    how many of its children are among them.
   * 2. A commit is "ready" once all its children have been shown. Among the
   *    ready ones, show the newest, then release its parents.
   */
  log(revision = 'HEAD', options: { maxCount?: number } = {}): LogEntry[] {
    if (revision === 'HEAD' && !this.head()) {
      throw new Error(`your current branch '${this.currentBranch()}' does not have any commits yet`)
    }
    const start = this.#resolveCommit(revision)
    const commits = new Map<ObjectId, Commit>()
    const pendingChildren = new Map<ObjectId, number>()
    for (const stack = [start]; stack.length > 0; ) {
      const oid = stack.pop() as ObjectId
      if (commits.has(oid)) continue
      const commit = this.objects.readAs(oid, 'commit')
      commits.set(oid, commit)
      for (const parent of commit.parents) {
        pendingChildren.set(parent, (pendingChildren.get(parent) ?? 0) + 1)
        stack.push(parent)
      }
    }

    const entries: LogEntry[] = []
    const ready = [start]
    const time = (oid: ObjectId) => commits.get(oid)?.committer.timestamp ?? 0
    while (ready.length > 0 && entries.length < (options.maxCount ?? Infinity)) {
      ready.sort((a, b) => time(a) - time(b))
      const oid = ready.pop() as ObjectId
      const commit = commits.get(oid) as Commit
      entries.push({ oid, commit })
      for (const parent of commit.parents) {
        const left = (pendingChildren.get(parent) ?? 1) - 1
        pendingChildren.set(parent, left)
        if (left === 0) ready.push(parent)
      }
    }
    return entries
  }

  /** Reads any object, such as `git cat-file -p HEAD:README.md` minus the path syntax. */
  readObject(revision: string): { oid: ObjectId; object: GitObject } {
    const oid = this.resolve(revision)
    return { oid, object: this.objects.read(oid) }
  }

  // -------------------------------------------------------------------------
  // Branches and tags
  // -------------------------------------------------------------------------

  /** `git branch <name> [start]`: one new file containing a commit id. */
  branch(name: string, startPoint = 'HEAD'): ObjectId {
    if (!isValidRefName(name)) throw new Error(`'${name}' is not a valid branch name`)
    if (this.refs.exists(`refs/heads/${name}`)) throw new Error(`a branch named '${name}' already exists`)
    const oid = this.#resolveCommit(startPoint)
    this.refs.update(`refs/heads/${name}`, oid)
    return oid
  }

  /** `git branch -d`: refuses to lose commits unless forced (`-D`). */
  deleteBranch(name: string, options: { force?: boolean } = {}): void {
    const ref = `refs/heads/${name}`
    const oid = this.refs.resolve(ref)
    if (!oid) throw new Error(`branch '${name}' not found`)
    if (this.currentBranch() === name) throw new Error(`cannot delete branch '${name}': it is checked out`)
    const head = this.head()
    if (!options.force && (!head || !isAncestor(this.objects, oid, head))) {
      throw new Error(`the branch '${name}' is not fully merged (use force to delete it anyway)`)
    }
    this.refs.delete(ref)
  }

  branches(): { name: string; oid: ObjectId; current: boolean }[] {
    const current = this.currentBranch()
    return [...this.refs.list('refs/heads/')].map(([ref, oid]) => {
      const name = shortName(ref)
      return { name, oid, current: name === current }
    })
  }

  /**
   * `git tag <name>` writes a ref, like a branch that never moves (a
   * "lightweight" tag). With a message it first writes a tag object, which
   * records who tagged what and why (an "annotated" tag).
   */
  tag(name: string, revision = 'HEAD', options: { message?: string } = {}): ObjectId {
    if (!isValidRefName(name)) throw new Error(`'${name}' is not a valid tag name`)
    if (this.refs.exists(`refs/tags/${name}`)) throw new Error(`tag '${name}' already exists`)
    let oid = this.resolve(revision)
    if (options.message !== undefined) {
      const target = this.objects.read(oid)
      oid = this.objects.write({
        type: 'tag',
        object: oid,
        objectType: target.type,
        tag: name,
        tagger: this.#signature(),
        message: `${options.message.replace(/\s+$/, '')}\n`,
      })
    }
    this.refs.update(`refs/tags/${name}`, oid)
    return oid
  }

  tags(): string[] {
    return [...this.refs.list('refs/tags/').keys()].map(shortName)
  }

  // -------------------------------------------------------------------------
  // checkout, reset
  // -------------------------------------------------------------------------

  /**
   * `git switch <branch>` / `git checkout <revision>`. A branch name makes
   * HEAD point to the branch; anything else detaches HEAD at that commit.
   * Local changes are carried over when the target does not touch those files.
   */
  checkout(target: string, options: { createBranch?: boolean } = {}): void {
    if (options.createBranch) this.branch(target)
    if (this.readIndex().conflicts().length > 0) throw new Error('you need to resolve your current index first')
    const isBranch = this.refs.exists(`refs/heads/${target}`)
    const oid = isBranch ? this.refs.resolve(`refs/heads/${target}`) : this.#resolveCommit(target)
    if (!oid) throw new Error(`unknown revision: ${target}`)
    this.#moveTo(commitSnapshot(this.objects, oid))
    if (isBranch) this.refs.setSymbolic('HEAD', `refs/heads/${target}`)
    else this.refs.setDirect('HEAD', oid)
  }

  /**
   * Moves index and working tree from HEAD's snapshot to `target`, touching
   * only the paths that differ between the two (a "two-way merge"). For each
   * of those paths, a local change would be lost, so the move is refused:
   * nothing is written unless every path is safe.
   */
  #moveTo(target: FlatTree): void {
    const index = this.readIndex()
    const tracked = index.tracked()
    const current = commitSnapshot(this.objects, this.head())
    const changes = sortedUnion(current.keys(), target.keys()).filter(
      (path) => !sameEntry(current.get(path), target.get(path)),
    )

    const blocked = changes.filter((path) => {
      const entry = tracked.get(path)
      const staged = entry && toFlat(entry)
      if (!sameEntry(staged, current.get(path))) return !sameEntry(staged, target.get(path)) // staged change
      if (entry) return this.workTree.exists(path) && this.#isModified(entry, index) // unstaged change
      // Untracked file in the way of a file the target adds.
      if (!this.workTree.exists(path)) return false
      return hashObject('blob', this.workTree.read(path)) !== target.get(path)?.oid
    })
    if (blocked.length > 0) {
      throw new Error(`your local changes would be overwritten: ${blocked.join(', ')} (commit or discard them)`)
    }

    for (const path of changes) {
      const entry = target.get(path)
      if (entry) {
        this.workTree.write(path, this.objects.readAs(entry.oid, 'blob').content, entry.mode)
        index.set({ path, ...entry, stage: 0, stat: statDataFrom(this.workTree.stat(path)) })
      } else {
        this.workTree.remove(path)
        index.remove(path)
      }
    }
    this.#writeIndex(index)
  }

  /**
   * `git reset <revision>` moves the current branch (not HEAD's target, the
   * branch itself), which is how commits are "undone":
   *   soft   only the branch moves; the index still holds the old content (staged)
   *   mixed  the index is reset too; changes stay in the working tree (unstaged)
   *   hard   the working tree is reset too; local changes are gone
   */
  reset(revision = 'HEAD', mode: ResetMode = 'mixed'): void {
    const oid = this.#resolveCommit(revision)
    this.refs.update('HEAD', oid)
    if (mode === 'soft') return

    const target = commitSnapshot(this.objects, oid)
    const old = this.readIndex()
    const index = Index.fromEntries(
      [...target].map(([path, entry]) => {
        const previous = old.get(path)
        // Keep cached stat data when the content is the same: status stays fast.
        const stat = previous && previous.oid === entry.oid ? previous.stat : EMPTY_STAT
        return { path, ...entry, stage: 0 as Stage, stat }
      }),
    )
    if (mode === 'hard') {
      for (const entry of old.entries()) if (!target.has(entry.path)) this.workTree.remove(entry.path)
      for (const [path, entry] of target) {
        this.workTree.write(path, this.objects.readAs(entry.oid, 'blob').content, entry.mode)
        index.set({ path, ...entry, stage: 0, stat: statDataFrom(this.workTree.stat(path)) })
      }
    }
    this.#writeIndex(index)
    this.#clearMergeState() // `git reset --hard` is also how a conflicted merge is aborted
  }

  // -------------------------------------------------------------------------
  // merge
  // -------------------------------------------------------------------------

  /**
   * `git merge <revision>`:
   *   - their commit is already in our history  → nothing to do
   *   - our commit is in their history         → fast-forward: just move the branch
   *   - otherwise: three-way merge from the merge base, then a commit with two
   *     parents. On conflict, stop: markers in the files, stages in the index,
   *     `MERGE_HEAD` remembers the other side until `git commit`.
   */
  merge(revision: string, options: { message?: string } = {}): MergeResult {
    if (this.#readMergeHead()) throw new Error('you have not concluded your merge (MERGE_HEAD exists)')
    const ours = this.head()
    if (!ours) throw new Error('cannot merge into an unborn branch')
    const theirs = this.#resolveCommit(revision)
    const status = this.status()
    if (status.staged.length > 0 || status.unstaged.length > 0) {
      throw new Error('your local changes would be overwritten by merge (commit or discard them)')
    }

    if (isAncestor(this.objects, theirs, ours)) return { type: 'up-to-date' }
    if (isAncestor(this.objects, ours, theirs)) {
      this.#moveTo(commitSnapshot(this.objects, theirs))
      this.refs.update('HEAD', theirs)
      return { type: 'fast-forward', oid: theirs }
    }

    const [base] = mergeBases(this.objects, ours, theirs)
    if (!base) throw new Error('refusing to merge unrelated histories')
    const oursTree = commitSnapshot(this.objects, ours)
    const result = mergeTrees(
      this.objects,
      commitSnapshot(this.objects, base),
      oursTree,
      commitSnapshot(this.objects, theirs),
      { ours: 'HEAD', theirs: revision },
    )
    const isBranch = expandRef(this.refs, revision)?.startsWith('refs/heads/')
    const message = options.message ?? `Merge ${isBranch ? 'branch' : 'commit'} '${revision}'`

    // Clean paths go through the normal checkout path. Conflicted paths keep
    // our version for now and are overwritten just below.
    const target: FlatTree = new Map(result.merged)
    for (const path of result.conflicts.keys()) {
      const ourEntry = oursTree.get(path)
      if (ourEntry) target.set(path, ourEntry)
    }
    this.#moveTo(target)

    if (result.conflicts.size === 0) {
      const tree = writeTree(this.objects, result.merged)
      const oid = this.#writeCommit(tree, [ours, theirs], message)
      this.refs.update('HEAD', oid)
      return { type: 'merge', oid }
    }

    const index = this.readIndex()
    for (const [path, conflict] of result.conflicts) {
      this.workTree.write(path, conflict.content)
      index.remove(path)
      const stages = [conflict.base, conflict.ours, conflict.theirs] as const
      stages.forEach((entry, i) => {
        if (entry) index.set({ path, ...entry, stage: (i + 1) as Stage, stat: EMPTY_STAT })
      })
    }
    this.#writeIndex(index)
    writeFileSync(join(this.gitDir, 'MERGE_HEAD'), `${theirs}\n`)
    writeFileSync(join(this.gitDir, 'MERGE_MSG'), `${message}\n`)
    return { type: 'conflict', conflicts: [...result.conflicts.keys()] }
  }

  #readMergeHead(): ObjectId | undefined {
    const path = join(this.gitDir, 'MERGE_HEAD')
    return existsSync(path) ? readFileSync(path, 'utf8').trim() : undefined
  }

  #clearMergeState(): void {
    rmSync(join(this.gitDir, 'MERGE_HEAD'), { force: true })
    rmSync(join(this.gitDir, 'MERGE_MSG'), { force: true })
  }

  /** Commits reachable from `revision` (for tests and tools). */
  reachable(revision = 'HEAD'): Set<ObjectId> {
    return ancestors(this.objects, this.#resolveCommit(revision))
  }
}

function toFlat(entry: IndexEntry): FlatEntry {
  return { mode: entry.mode, oid: entry.oid }
}

function sortedUnion(a: Iterable<string>, b: Iterable<string>): string[] {
  return [...new Set([...a, ...b])].sort((x, y) => Buffer.compare(Buffer.from(x), Buffer.from(y)))
}

/** `./src/` → `src`, `.` → `` (everything). Paths are relative to the repository root. */
function normalizePathspec(pathspec: string): string {
  const path = pathspec.replaceAll('\\', '/').replace(/^\.\/?/, '').replace(/\/+$/, '')
  return path === '.' ? '' : path
}

function underPath(path: string, prefix: string): boolean {
  return prefix === '' || path === prefix || path.startsWith(`${prefix}/`)
}

function diffSnapshots(
  paths: string[],
  before: (path: string) => DiffSide | undefined,
  after: (path: string) => DiffSide | undefined,
): string {
  return paths
    .map((path) => {
      const a = before(path)
      const b = after(path)
      return a?.oid === b?.oid && a?.mode === b?.mode ? '' : formatFileDiff(path, a, b)
    })
    .join('')
}
