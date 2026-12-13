// What survives a crash: the write-ahead log and snapshot files on a disk
// that loses whatever was not fsynced.

import { describe, expect, it } from 'vitest'
import type { Entry } from '../src/raft/types.ts'
import { MemoryDisk } from '../src/wal/disk.ts'
import { Snapshotter } from '../src/wal/snap.ts'
import { WAL } from '../src/wal/wal.ts'

const entry = (index: number, term = 1, data = `e${index}`): Entry => ({ index, term, type: 'normal', data })

describe('WAL', () => {
  it('replays entries and the last hard state', () => {
    const disk = new MemoryDisk()
    const wal = WAL.create(disk, { memberId: 7 })
    wal.save({ term: 1, vote: 2, commit: 0 }, [entry(1), entry(2)])
    wal.save({ term: 1, vote: 2, commit: 2 }, [entry(3)])
    const { contents } = WAL.open(disk)
    expect(contents.metadata).toEqual({ memberId: 7 })
    expect(contents.hardState).toEqual({ term: 1, vote: 2, commit: 2 })
    expect(contents.entries.map((e) => e.index)).toEqual([1, 2, 3])
  })

  it('a later entry at an index replaces the earlier one and everything after it', () => {
    const disk = new MemoryDisk()
    const wal = WAL.create(disk, { memberId: 1 })
    wal.save(undefined, [entry(1), entry(2), entry(3)])
    wal.save(undefined, [entry(2, 2, 'new')])
    expect(WAL.open(disk).contents.entries.map((e) => `${e.index}:${e.data}`)).toEqual(['1:e1', '2:new'])
  })

  it('fsyncs for new entries and for a new term or vote, not for a commit index alone', () => {
    const disk = new MemoryDisk()
    const wal = WAL.create(disk, { memberId: 1 })
    const before = disk.syncs
    wal.save({ term: 2, vote: 1, commit: 0 }, [])
    expect(disk.syncs).toBe(before + 1)
    wal.save({ term: 2, vote: 1, commit: 5 }, [])
    expect(disk.syncs).toBe(before + 1)
    wal.save(undefined, [entry(1, 2)])
    expect(disk.syncs).toBe(before + 2)
  })

  it('a crash loses what was not synced, and nothing that was', () => {
    const disk = new MemoryDisk()
    const wal = WAL.create(disk, { memberId: 1 })
    wal.save({ term: 1, vote: 1, commit: 0 }, [entry(1)])
    wal.save({ term: 1, vote: 1, commit: 1 }, []) // commit only: buffered
    disk.crash()
    const { contents } = WAL.open(disk)
    expect(contents.entries).toHaveLength(1)
    expect(contents.hardState.commit).toBe(0) // Raft learns it again from the leader
  })

  it('a torn last record is cut off, and the log can be appended to again', () => {
    const disk = new MemoryDisk()
    const wal = WAL.create(disk, { memberId: 1 })
    wal.save(undefined, [entry(1)])
    disk.append('wal/0000000000000000.wal', Buffer.from('not synced'))
    wal.save({ term: 1, vote: 0, commit: 1 }, []) // buffered behind it, then a crash mid-write
    disk.crash(20)
    const { wal: reopened, contents } = WAL.open(disk)
    expect(contents.entries.map((e) => e.index)).toEqual([1])
    reopened.save(undefined, [entry(2)])
    expect(WAL.open(disk).contents.entries.map((e) => e.index)).toEqual([1, 2])
  })

  it('a bad record in the middle is corruption, not a torn write', () => {
    const disk = new MemoryDisk()
    const wal = WAL.create(disk, { memberId: 1 })
    wal.save(undefined, [entry(1), entry(2)])
    const data = Buffer.from(disk.read('wal/0000000000000000.wal')!)
    data[30] = data[30]! ^ 0xff // a byte inside the first entry, with another record after it
    disk.writeFile('wal/0000000000000000.wal', data)
    expect(() => WAL.open(disk)).toThrow(/crc mismatch/)
  })

  it('replay skips what a snapshot covers', () => {
    const disk = new MemoryDisk()
    const wal = WAL.create(disk, { memberId: 1 })
    wal.save(undefined, [entry(1), entry(2), entry(3)])
    wal.saveSnapshot({ index: 2, term: 1 })
    expect(WAL.open(disk, 2).contents.entries.map((e) => e.index)).toEqual([3])
  })
})

describe('Snapshotter', () => {
  it('loads the newest intact snapshot', () => {
    const disk = new MemoryDisk()
    const snap = new Snapshotter(disk)
    expect(snap.load()).toBeNull()
    snap.save({ index: 10, term: 1, confState: { voters: [1] }, data: 'old' })
    snap.save({ index: 20, term: 2, confState: { voters: [1] }, data: 'new' })
    expect(snap.load()?.data).toBe('new')
    const name = disk.list('snap/').at(-1)!
    const bytes = Buffer.from(disk.read(name)!)
    bytes[bytes.length - 3] = bytes[bytes.length - 3]! ^ 0xff
    disk.writeFile(name, bytes)
    expect(snap.load()?.data).toBe('old') // the damaged one is skipped
  })
})
