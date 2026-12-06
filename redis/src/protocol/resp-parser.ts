/**
 * An incremental parser for RESP (REdis Serialization Protocol), version 2.
 *
 * RESP is a line-based text protocol where every value starts with a type byte:
 *
 *   +OK\r\n                      simple string
 *   -ERR something\r\n           error
 *   :42\r\n                      integer
 *   $5\r\nhello\r\n              bulk string (length-prefixed, so it may contain \r\n)
 *   $-1\r\n                      null
 *   *2\r\n$3\r\nGET\r\n$1\r\nk\r\n   array (here: the command GET k)
 *
 * TCP is a byte stream, not a message stream: one `data` event may hold half
 * a command, or three commands at once (pipelining). So the parser keeps a
 * buffer, and `next*()` returns a value only once it is complete, leaving
 * any partial tail in the buffer for the next chunk.
 *
 * The same parser reads client requests (server side) and replies (client side).
 */

/** An error reply received from the server (`-ERR ...`). */
export class RespError extends Error {}

/** The peer sent bytes that are not valid RESP. */
export class ProtocolError extends Error {}

export type RespValue = string | number | bigint | null | RespError | RespValue[]

interface Parsed {
  readonly value: RespValue
  /** Offset just after the value. */
  readonly end: number
}

const CR_LF = '\r\n'

export class RespParser {
  #buffer: Buffer = Buffer.alloc(0)

  feed(chunk: Buffer): void {
    this.#buffer = this.#buffer.length === 0 ? chunk : Buffer.concat([this.#buffer, chunk])
  }

  /** Bytes received but not yet parsed (an incomplete value). */
  get pendingBytes(): number {
    return this.#buffer.length
  }

  /** The next complete value, or `undefined` if more bytes are needed. */
  nextValue(): RespValue | undefined {
    const parsed = readValue(this.#buffer, 0)
    if (!parsed) return undefined
    this.#buffer = this.#buffer.subarray(parsed.end)
    return parsed.value
  }

  /**
   * The next complete *command*: an array of strings. Also accepts the
   * "inline" format (`SET k v\r\n`) that humans type into telnet. Returns
   * an empty array for an empty inline line, which the server ignores.
   */
  nextCommand(): string[] | undefined {
    if (this.#buffer.length === 0) return undefined

    if (this.#buffer[0] !== 0x2a /* '*' */) {
      const lineEnd = this.#buffer.indexOf('\n')
      if (lineEnd === -1) return undefined
      const line = this.#buffer.toString('utf8', 0, lineEnd).replace(/\r$/, '')
      this.#buffer = this.#buffer.subarray(lineEnd + 1)
      return line.split(/\s+/).filter((part) => part !== '')
    }

    const value = this.nextValue()
    if (value === undefined) return undefined
    if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
      throw new ProtocolError('expected an array of bulk strings')
    }
    return value as string[]
  }
}

/**
 * Parses one value starting at `start`, or returns `undefined` if the buffer
 * ends before the value does. Nothing is consumed until a whole value is
 * available, so a partial value is simply re-parsed when more bytes arrive.
 * (Real Redis keeps the parsing state between reads to avoid re-scanning;
 * re-parsing keeps this version stateless and much easier to follow.)
 */
function readValue(buffer: Buffer, start: number): Parsed | undefined {
  if (start >= buffer.length) return undefined
  const lineEnd = buffer.indexOf(CR_LF, start)
  if (lineEnd === -1) return undefined

  const type = String.fromCharCode(buffer[start]!)
  const line = buffer.toString('utf8', start + 1, lineEnd)
  const afterLine = lineEnd + 2

  switch (type) {
    case '+':
      return { value: line, end: afterLine }
    case '-':
      return { value: new RespError(line), end: afterLine }
    case ':':
      return { value: parseInteger(line), end: afterLine }
    case '$': {
      const length = parseLength(line)
      if (length === -1) return { value: null, end: afterLine }
      const dataEnd = afterLine + length
      if (buffer.length < dataEnd + 2) return undefined
      if (buffer.toString('latin1', dataEnd, dataEnd + 2) !== CR_LF) {
        throw new ProtocolError('bulk string not terminated by CRLF')
      }
      return { value: buffer.toString('utf8', afterLine, dataEnd), end: dataEnd + 2 }
    }
    case '*': {
      const count = parseLength(line)
      if (count === -1) return { value: null, end: afterLine }
      const items: RespValue[] = []
      let offset = afterLine
      for (let i = 0; i < count; i++) {
        const item = readValue(buffer, offset)
        if (!item) return undefined
        items.push(item.value)
        offset = item.end
      }
      return { value: items, end: offset }
    }
    default:
      throw new ProtocolError(`unexpected type byte '${type}'`)
  }
}

function parseLength(text: string): number {
  if (!/^(-1|\d+)$/.test(text)) throw new ProtocolError(`invalid length '${text}'`)
  return Number(text)
}

function parseInteger(text: string): number | bigint {
  if (!/^-?\d+$/.test(text)) throw new ProtocolError(`invalid integer '${text}'`)
  const value = BigInt(text)
  // Redis integers are 64-bit; JS numbers are exact only up to 2^53.
  return value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value
}
