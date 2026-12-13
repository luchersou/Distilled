// The write-ahead log: Raft's durable memory. Everything Raft must not forget
// across a crash goes here before the node tells anyone about it: log
// entries, and the hard state (term, vote, commit). One file of records:
//
//   ┌────────────┬───────────┬──────┬──────────────┐
//   │ length u32 │ crc32 u32 │ type │ payload JSON │   × n
//   └────────────┴───────────┴──────┴──────────────┘
//
// Reading it back replays the records in order: a later entry at an index
// replaces the one before it (the leader overwrote it), the last state
// record wins. A crash mid-append leaves a torn record at the end; its
// length or checksum gives it away, and the file is cut back to the last
// whole record. A bad record anywhere else is corruption: an error.
//
// Snapshots are files of their own (see snap.ts); the WAL only records that
// one was taken, so replay can start after it.

import { crc32 } from 'node:zlib'
import type { Entry, HardState } from '../raft/types.ts'
import type { Disk } from './disk.ts'

const FILE = 'wal/0000000000000000.wal'
const TYPES = ['metadata', 'entry', 'state', 'snapshot'] as const
type RecordType = (typeof TYPES)[number]

function encode(type: RecordType, payload: unknown): Buffer {
  const body = Buffer.concat([Buffer.from([TYPES.indexOf(type)]), Buffer.from(JSON.stringify(payload))])
  const header = Buffer.alloc(8)
  header.writeUInt32LE(body.length, 0)
  header.writeUInt32LE(crc32(body), 4)
  return Buffer.concat([header, body])
}

export interface WALContents {
  metadata: { memberId: number }
  hardState: HardState
  /** Entries after the snapshot the replay started from. */
  entries: Entry[]
}

export class WAL {
  private readonly disk: Disk
  /** The term and vote last written: only changes to these force an fsync. */
  private last: HardState = { term: 0, vote: 0, commit: 0 }

  private constructor(disk: Disk) {
    this.disk = disk
  }

  static exists(disk: Disk): boolean {
    return disk.read(FILE) !== null
  }

  static create(disk: Disk, metadata: { memberId: number }): WAL {
    disk.append(FILE, encode('metadata', metadata))
    disk.sync(FILE)
    return new WAL(disk)
  }

  /** Replay the log, skipping what the snapshot at `snapIndex` already covers. */
  static open(disk: Disk, snapIndex = 0): { wal: WAL; contents: WALContents } {
    const data = Buffer.from(disk.read(FILE)!)
    let metadata = { memberId: 0 }
    let hardState: HardState = { term: 0, vote: 0, commit: 0 }
    let entries: Entry[] = []
    let offset = 0
    while (offset < data.length) {
      const torn = (why: string) => {
        if (offset === 0) throw new Error(`wal: ${why} in the first record`)
        disk.writeFile(FILE, data.subarray(0, offset)) // repair: cut the torn tail
      }
      if (data.length - offset < 8) {
        torn('truncated header')
        break
      }
      const length = data.readUInt32LE(offset)
      const body = data.subarray(offset + 8, offset + 8 + length)
      if (body.length < length || crc32(body) !== data.readUInt32LE(offset + 4)) {
        if (offset + 8 + length < data.length) throw new Error(`wal: crc mismatch at offset ${offset}`)
        torn('torn record')
        break
      }
      const type = TYPES[body[0]!]
      const payload = JSON.parse(body.subarray(1).toString())
      if (type === 'metadata') metadata = payload
      else if (type === 'state') hardState = payload
      else if (type === 'entry' && payload.index > snapIndex) {
        // The leader replaced our tail: drop everything from this index on.
        entries = entries.filter((e) => e.index < payload.index)
        entries.push(payload)
      }
      offset += 8 + length
    }
    const wal = new WAL(disk)
    wal.last = hardState
    return { wal, contents: { metadata, hardState, entries } }
  }

  /**
   * Append entries and the hard state, and fsync if Raft needs it: new
   * entries (a follower acknowledges them right after) or a new term or vote
   * (a node must never vote twice in a term). A commit index alone can be
   * recomputed from the others after a crash.
   */
  save(hardState: HardState | undefined, entries: Entry[]): void {
    for (const entry of entries) this.disk.append(FILE, encode('entry', entry))
    let mustSync = entries.length > 0
    if (hardState) {
      this.disk.append(FILE, encode('state', hardState))
      mustSync ||= hardState.term !== this.last.term || hardState.vote !== this.last.vote
      this.last = hardState
    }
    if (mustSync) this.disk.sync(FILE)
  }

  saveSnapshot(meta: { index: number; term: number }): void {
    this.disk.append(FILE, encode('snapshot', meta))
    this.disk.sync(FILE)
  }
}
