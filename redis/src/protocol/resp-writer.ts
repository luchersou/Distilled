/**
 * Encodes command results as RESP.
 *
 * Commands do not write bytes themselves; they return a `Reply` value and
 * this module serializes it. The mapping from JS values is:
 *
 *   SimpleString -> +OK         ErrorReply -> -ERR ...
 *   number|bigint -> :42        string     -> $5 hello (bulk)
 *   null          -> $-1        array      -> *n ...
 *
 * Bulk lengths are in *bytes*, not characters: `'é'` is 1 character but
 * 2 bytes in UTF-8, and the peer reads exactly the announced number of bytes.
 */

export class SimpleString {
  readonly value: string
  constructor(value: string) {
    this.value = value
  }
}

export class ErrorReply {
  readonly message: string
  constructor(message: string) {
    this.message = message
  }
}

export type Reply = SimpleString | ErrorReply | number | bigint | string | null | ReadonlyArray<Reply>

export const OK = new SimpleString('OK')

export function encodeReply(reply: Reply): string {
  if (reply === null) return '$-1\r\n'
  if (typeof reply === 'string') return `$${Buffer.byteLength(reply)}\r\n${reply}\r\n`
  if (typeof reply === 'number' || typeof reply === 'bigint') return `:${reply}\r\n`
  if (reply instanceof SimpleString) return `+${reply.value}\r\n`
  if (reply instanceof ErrorReply) return `-${reply.message}\r\n`
  return `*${reply.length}\r\n${reply.map(encodeReply).join('')}`
}

/** Encodes a command the way clients send it: an array of bulk strings. */
export function encodeCommand(argv: ReadonlyArray<string>): string {
  return encodeReply(argv)
}
