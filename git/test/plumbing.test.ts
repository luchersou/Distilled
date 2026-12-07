import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { inflateSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import {
  FileMode,
  hashObject,
  idOf,
  Index,
  isValidRefName,
  ObjectStore,
  parse,
  RefStore,
  serialize,
  type Commit,
  type IndexEntry,
} from '../src/index.ts'
import { EMPTY_STAT } from '../src/staging-index.ts'
import { tempDir } from './helpers.ts'

const sig = { name: 'Ada', email: 'ada@example.com', timestamp: 1_700_000_000, timezone: '+0100' }

describe('objects', () => {
  it('hashes exactly like Git', () => {
    // `echo hello | git hash-object --stdin` and the well-known empty tree.
    expect(hashObject('blob', Buffer.from('hello\n'))).toBe('ce013625030ba8dba906f756967f9e9ca394464a')
    expect(hashObject('blob', Buffer.alloc(0))).toBe('e69de29bb2d1d6434b8b29ae775ad8c2e48c5391')
    expect(idOf({ type: 'tree', entries: [] })).toBe('4b825dc642cb6eb9a060e54bf8d69288fbee4904')
  })

  it('sorts tree entries as Git does: a directory sorts as if its name ended in /', () => {
    const blob = hashObject('blob', Buffer.from('x'))
    const tree = {
      type: 'tree' as const,
      entries: [
        { mode: FileMode.tree, name: 'foo', oid: blob },
        { mode: FileMode.file, name: 'foo.txt', oid: blob },
        { mode: FileMode.file, name: 'foo-bar', oid: blob },
      ],
    }
    const parsed = parse('tree', serialize(tree))
    expect(parsed.type === 'tree' && parsed.entries.map((e) => e.name)).toEqual(['foo-bar', 'foo.txt', 'foo'])
  })

  it('round-trips commits and tags through their text format', () => {
    const commit: Commit = {
      type: 'commit',
      tree: '4b825dc642cb6eb9a060e54bf8d69288fbee4904',
      parents: ['ce013625030ba8dba906f756967f9e9ca394464a', 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391'],
      author: sig,
      committer: { ...sig, name: 'Bob', timezone: '-0300' },
      message: 'Subject\n\nBody line\n',
    }
    expect(serialize(commit).toString()).toBe(
      'tree 4b825dc642cb6eb9a060e54bf8d69288fbee4904\n' +
        'parent ce013625030ba8dba906f756967f9e9ca394464a\n' +
        'parent e69de29bb2d1d6434b8b29ae775ad8c2e48c5391\n' +
        'author Ada <ada@example.com> 1700000000 +0100\n' +
        'committer Bob <ada@example.com> 1700000000 -0300\n' +
        '\nSubject\n\nBody line\n',
    )
    expect(parse('commit', serialize(commit))).toEqual(commit)

    const tag = { type: 'tag' as const, object: commit.tree, objectType: 'tree' as const, tag: 'v1', tagger: sig, message: 'x\n' }
    expect(parse('tag', serialize(tag))).toEqual(tag)
  })

  it('stores zlib-compressed loose objects, once per content', () => {
    const dir = tempDir()
    const store = new ObjectStore(dir)
    const oid = store.write({ type: 'blob', content: Buffer.from('hello\n') })
    const file = join(dir, 'objects', oid.slice(0, 2), oid.slice(2))
    expect(inflateSync(readFileSync(file)).toString()).toBe('blob 6\0hello\n')
    expect(store.write({ type: 'blob', content: Buffer.from('hello\n') })).toBe(oid)
    expect(store.read(oid)).toEqual({ type: 'blob', content: Buffer.from('hello\n') })
    expect(() => store.readAs(oid, 'tree')).toThrow('is a blob, not a tree')
  })

  it('finds objects by an abbreviated id', () => {
    const store = new ObjectStore(tempDir())
    const oid = store.write({ type: 'blob', content: Buffer.from('hello\n') })
    expect(store.findByPrefix('ce0136')).toEqual([oid])
    expect(store.findByPrefix('ffff')).toEqual([])
  })
})

describe('refs', () => {
  it('resolves symbolic refs, and an unborn branch to nothing', () => {
    const refs = new RefStore(tempDir())
    refs.setSymbolic('HEAD', 'refs/heads/main')
    expect(refs.resolve('HEAD')).toBeUndefined()
    refs.update('HEAD', 'a'.repeat(40)) // through HEAD: creates the branch
    expect(refs.read('refs/heads/main')).toBe('a'.repeat(40))
    expect(refs.read('HEAD')).toBe('ref: refs/heads/main')
    expect(refs.resolve('HEAD')).toBe('a'.repeat(40))
  })

  it('detaches HEAD with setDirect', () => {
    const refs = new RefStore(tempDir())
    refs.setSymbolic('HEAD', 'refs/heads/main')
    refs.setDirect('HEAD', 'b'.repeat(40))
    expect(refs.symbolicTarget('HEAD')).toBeUndefined()
    expect(refs.exists('refs/heads/main')).toBe(false)
  })

  it('refuses to update a ref another process has locked', () => {
    const dir = tempDir()
    const refs = new RefStore(dir)
    refs.update('refs/heads/main', 'a'.repeat(40))
    writeFileSync(join(dir, 'refs/heads/main.lock'), '')
    expect(() => refs.update('refs/heads/main', 'b'.repeat(40))).toThrow('unable to lock')
    expect(refs.resolve('refs/heads/main')).toBe('a'.repeat(40))
  })

  it('lists loose and packed refs, loose ones winning', () => {
    const dir = tempDir()
    writeFileSync(
      join(dir, 'packed-refs'),
      `# pack-refs with: peeled fully-peeled sorted\n${'1'.repeat(40)} refs/heads/old\n${'2'.repeat(40)} refs/heads/main\n`,
    )
    const refs = new RefStore(dir)
    refs.update('refs/heads/main', '3'.repeat(40))
    refs.update('refs/heads/feature/login', '4'.repeat(40))
    expect(Object.fromEntries(refs.list('refs/heads/'))).toEqual({
      'refs/heads/feature/login': '4'.repeat(40),
      'refs/heads/main': '3'.repeat(40),
      'refs/heads/old': '1'.repeat(40),
    })
    refs.delete('refs/heads/feature/login')
    expect(existsSync(join(dir, 'refs/heads/feature'))).toBe(false)
  })

  it('validates names like git check-ref-format', () => {
    for (const ok of ['main', 'feature/login', 'v1.0', 'fix-123']) expect(isValidRefName(ok)).toBe(true)
    for (const bad of ['', '-x', 'a..b', 'a b', 'a~1', 'a^', 'a:b', 'x.lock', '.hidden', 'a/', 'a@{1}', '@']) {
      expect(isValidRefName(bad), bad).toBe(false)
    }
  })
})

describe('index', () => {
  const entry = (path: string, stage: IndexEntry['stage'] = 0): IndexEntry => ({
    path,
    oid: hashObject('blob', Buffer.from(path)),
    mode: 0o100644,
    stage,
    stat: { ...EMPTY_STAT, size: path.length, mtimeSeconds: 1_700_000_000, mtimeNanoseconds: 42 },
  })

  it('round-trips through the binary format, sorted by path', () => {
    const file = join(tempDir(), 'index')
    const index = Index.empty()
    for (const path of ['src/z.ts', 'README.md', 'a-very/long/path/name/to/test/padding.txt']) index.set(entry(path))
    index.write(file)
    const data = readFileSync(file)
    expect(data.toString('latin1', 0, 4)).toBe('DIRC')
    expect((data.length - 12 - 20) % 8).toBe(0) // every entry is padded to 8 bytes
    const read = Index.read(file)
    expect(read.entries().map((e) => e.path)).toEqual(['README.md', 'a-very/long/path/name/to/test/padding.txt', 'src/z.ts'])
    expect(read.get('README.md')).toEqual(entry('README.md'))
  })

  it('detects a corrupt file by its checksum', () => {
    const file = join(tempDir(), 'index')
    const index = Index.empty()
    index.set(entry('a'))
    index.write(file)
    const data = readFileSync(file)
    data[20] = (data[20] ?? 0) ^ 1
    writeFileSync(file, data)
    expect(() => Index.read(file)).toThrow('bad checksum')
  })

  it('keeps conflict stages until a stage 0 entry resolves them', () => {
    const index = Index.empty()
    index.set(entry('other'))
    for (const stage of [1, 2, 3] as const) index.set(entry('file', stage))
    expect(index.conflicts()).toEqual(['file'])
    expect(index.entries().map((e) => `${e.path}:${e.stage}`)).toEqual(['file:1', 'file:2', 'file:3', 'other:0'])
    expect(index.tracked().has('file')).toBe(false)
    index.set(entry('file'))
    expect(index.conflicts()).toEqual([])
    expect(index.entries().map((e) => `${e.path}:${e.stage}`)).toEqual(['file:0', 'other:0'])
  })
})
