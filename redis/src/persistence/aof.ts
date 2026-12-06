/**
 * The Append Only File: durability by logging every write command.
 *
 * Instead of saving the data, Redis saves the *commands that produced it*,
 * in the same RESP format clients use. Restarting is just replaying the file
 * through the normal command path. Appending is sequential I/O (fast), and
 * a crash can at worst cut the last command in half — which the loader
 * detects and trims.
 *
 * What gets logged is decided in `call()`: only commands that actually
 * changed data, sometimes rewritten (relative TTLs become absolute). The AOF
 * also tracks the database: it inserts a SELECT whenever the next command
 * targets a different database than the previous one.
 *
 * Left out: AOF rewriting (compacting the log in the background), fsync
 * policies (Redis fsyncs every second by default), and RDB snapshots.
 */
import { closeSync, existsSync, openSync, readFileSync, truncateSync, writeSync } from 'node:fs'
import { RespParser } from '../protocol/resp-parser.ts'
import { encodeCommand } from '../protocol/resp-writer.ts'

export class AppendOnlyFile {
  readonly path: string
  #fd: number | undefined
  #buffer: string[] = []
  /** Database of the last command written; -1 forces a SELECT first. */
  #selectedDb = -1

  constructor(path: string) {
    this.path = path
  }

  /**
   * Replays every complete command in the file through `execute`. If the
   * file ends with a partial command (a crash mid-write), the tail is cut
   * off so new commands are not appended after garbage.
   */
  load(execute: (argv: string[]) => void): number {
    if (!existsSync(this.path)) return 0
    const content = readFileSync(this.path)
    const parser = new RespParser()
    parser.feed(content)

    let count = 0
    for (let argv = parser.nextCommand(); argv !== undefined; argv = parser.nextCommand()) {
      execute(argv)
      count++
    }
    if (parser.pendingBytes > 0) {
      console.warn(`AOF: ignoring ${parser.pendingBytes} bytes of a truncated command at the end of the file`)
      truncateSync(this.path, content.length - parser.pendingBytes)
    }
    return count
  }

  open(): void {
    this.#fd ??= openSync(this.path, 'a')
  }

  append(dbIndex: number, argv: ReadonlyArray<string>): void {
    if (dbIndex !== this.#selectedDb) {
      this.#buffer.push(encodeCommand(['SELECT', String(dbIndex)]))
      this.#selectedDb = dbIndex
    }
    this.#buffer.push(encodeCommand(argv))
  }

  /**
   * Writes buffered commands to the file. The server calls this *before*
   * sending replies, so a client is never told "OK" for a write that has not
   * reached the file yet.
   */
  flush(): void {
    if (this.#buffer.length === 0 || this.#fd === undefined) return
    writeSync(this.#fd, this.#buffer.join(''))
    this.#buffer = []
  }

  close(): void {
    this.flush()
    if (this.#fd !== undefined) closeSync(this.#fd)
    this.#fd = undefined
  }
}
