// A disk that can crash. Appended bytes sit in a buffer, like the OS page
// cache, until `sync` (fsync) makes them durable. A crash keeps what was
// synced and, at most, a torn prefix of what was not. Writing a whole file
// is atomic, as a write to a temporary file and a rename are.

export interface Disk {
  read(name: string): Uint8Array | null
  append(name: string, data: Uint8Array): void
  sync(name: string): void
  /** Replace a file atomically and durably. */
  writeFile(name: string, data: Uint8Array): void
  list(prefix: string): string[]
}

export class MemoryDisk implements Disk {
  private readonly files = new Map<string, { durable: Buffer; buffered: Buffer }>()
  syncs = 0

  read(name: string): Uint8Array | null {
    const file = this.files.get(name)
    return file ? Buffer.concat([file.durable, file.buffered]) : null
  }

  append(name: string, data: Uint8Array): void {
    const file = this.files.get(name) ?? { durable: Buffer.alloc(0), buffered: Buffer.alloc(0) }
    file.buffered = Buffer.concat([file.buffered, data])
    this.files.set(name, file)
  }

  sync(name: string): void {
    const file = this.files.get(name)
    if (!file) return
    file.durable = Buffer.concat([file.durable, file.buffered])
    file.buffered = Buffer.alloc(0)
    this.syncs++
  }

  writeFile(name: string, data: Uint8Array): void {
    this.files.set(name, { durable: Buffer.from(data), buffered: Buffer.alloc(0) })
  }

  list(prefix: string): string[] {
    return [...this.files.keys()].filter((name) => name.startsWith(prefix)).sort()
  }

  /** Power loss. `torn`: how many unsynced bytes made it anyway (a partial write). */
  crash(torn = 0): void {
    for (const file of this.files.values()) {
      file.durable = Buffer.concat([file.durable, file.buffered.subarray(0, torn)])
      file.buffered = Buffer.alloc(0)
    }
  }
}
