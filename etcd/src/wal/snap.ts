// The snapshotter: Raft snapshots as files, `snap/<term>-<index>.snap`,
// each with a checksum. Loading takes the newest one that is intact: a
// snapshot is written before the WAL records it, so the WAL never points at
// a snapshot that is not on disk.

import { crc32 } from 'node:zlib'
import type { Snapshot } from '../raft/types.ts'
import type { Disk } from './disk.ts'

const hex = (n: number) => n.toString(16).padStart(16, '0')

export class Snapshotter {
  private readonly disk: Disk

  constructor(disk: Disk) {
    this.disk = disk
  }

  save(snapshot: Snapshot): void {
    const body = Buffer.from(JSON.stringify(snapshot))
    const header = Buffer.alloc(4)
    header.writeUInt32LE(crc32(body))
    this.disk.writeFile(`snap/${hex(snapshot.term)}-${hex(snapshot.index)}.snap`, Buffer.concat([header, body]))
  }

  /** The newest intact snapshot, or null. */
  load(): Snapshot | null {
    for (const name of this.disk.list('snap/').reverse()) {
      const data = Buffer.from(this.disk.read(name)!)
      if (data.length >= 4 && crc32(data.subarray(4)) === data.readUInt32LE(0)) {
        return JSON.parse(data.subarray(4).toString())
      }
    }
    return null
  }
}
