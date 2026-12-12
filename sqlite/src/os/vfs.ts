/**
 * The VFS: SQLite's only contact with the operating system.
 *
 * Everything above this file sees a database as a few byte arrays it can
 * read and write at an offset, make durable (`sync`), and delete. Porting
 * SQLite to a new platform means writing one of these (os_unix.c,
 * os_win.c, or a browser VFS on IndexedDB or OPFS).
 *
 * Two implementations:
 *   NodeVfs     real files, through node:fs
 *   MemoryVfs   files in memory, with a power switch: `crashAfterWrites(n)`
 *               throws after n writes, as if the machine lost power. The
 *               "disk" keeps exactly what was written before. Reopening
 *               the database on the same MemoryVfs is what happens after a
 *               reboot. The pager's tests use it to check that a commit is
 *               atomic, whatever moment the crash comes.
 *
 * File locking (the reason os_unix.c is 8,000 lines) is left out: the
 * model assumes one process at a time.
 */
import * as fs from 'node:fs'

export interface VfsFile {
  /** Reads `length` bytes at `offset`. Past the end of the file: zeros. */
  read(offset: number, length: number): Uint8Array
  write(offset: number, data: Uint8Array): void
  size(): number
  truncate(size: number): void
  /** Returns once everything written so far is on durable storage. */
  sync(): void
  close(): void
}

export interface Vfs {
  open(name: string): VfsFile
  exists(name: string): boolean
  delete(name: string): void
}

export class NodeVfs implements Vfs {
  open(name: string): VfsFile {
    const fd = fs.openSync(name, fs.existsSync(name) ? 'r+' : 'w+')
    return {
      read(offset, length) {
        const buffer = new Uint8Array(length)
        fs.readSync(fd, buffer, 0, length, offset)
        return buffer
      },
      write(offset, data) {
        fs.writeSync(fd, data, 0, data.length, offset)
      },
      size: () => fs.fstatSync(fd).size,
      truncate: (size) => fs.ftruncateSync(fd, size),
      sync: () => fs.fsyncSync(fd),
      close: () => fs.closeSync(fd),
    }
  }
  exists(name: string): boolean {
    return fs.existsSync(name)
  }
  delete(name: string): void {
    fs.rmSync(name, { force: true })
  }
}

export class PowerFailure extends Error {
  constructor() {
    super('power failure (simulated)')
  }
}

export class MemoryVfs implements Vfs {
  readonly files = new Map<string, Uint8Array>()
  /** Writes left before the simulated crash; Infinity: never. */
  private writesLeft = Infinity
  /** Every write, delete and truncate, in order: what the disk saw. */
  readonly operations: string[] = []

  /** After `n` more writes (or deletes, or truncates), every operation throws PowerFailure. */
  crashAfterWrites(n: number): void {
    this.writesLeft = n
  }

  /** Power back on. */
  restore(): void {
    this.writesLeft = Infinity
  }

  private spend(operation: string): void {
    if (this.writesLeft <= 0) throw new PowerFailure()
    this.writesLeft--
    this.operations.push(operation)
  }

  open(name: string): VfsFile {
    if (!this.files.has(name)) this.files.set(name, new Uint8Array(0))
    const vfs = this
    const get = () => vfs.files.get(name) ?? new Uint8Array(0)
    return {
      read(offset, length) {
        const out = new Uint8Array(length)
        out.set(get().subarray(offset, offset + length))
        return out
      },
      write(offset, data) {
        vfs.spend(`write ${name} @${offset} (${data.length} bytes)`)
        let content = get()
        if (offset + data.length > content.length) {
          const grown = new Uint8Array(offset + data.length)
          grown.set(content)
          content = grown
        }
        content.set(data, offset)
        vfs.files.set(name, content)
      },
      size: () => get().length,
      truncate(size) {
        vfs.spend(`truncate ${name} to ${size}`)
        const content = new Uint8Array(size)
        content.set(get().subarray(0, size))
        vfs.files.set(name, content)
      },
      sync() {
        if (vfs.writesLeft <= 0) throw new PowerFailure()
      },
      close() {},
    }
  }

  exists(name: string): boolean {
    return this.files.has(name)
  }

  delete(name: string): void {
    this.spend(`delete ${name}`)
    this.files.delete(name)
  }
}
