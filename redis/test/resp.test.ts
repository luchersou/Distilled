import { describe, expect, it } from 'vitest'
import { ProtocolError, RespError, RespParser } from '../src/protocol/resp-parser.ts'
import { encodeCommand, encodeReply, ErrorReply, OK } from '../src/protocol/resp-writer.ts'

describe('encodeReply', () => {
  it('encodes every reply type', () => {
    expect(encodeReply(OK)).toBe('+OK\r\n')
    expect(encodeReply(new ErrorReply('ERR nope'))).toBe('-ERR nope\r\n')
    expect(encodeReply(42)).toBe(':42\r\n')
    expect(encodeReply('hello')).toBe('$5\r\nhello\r\n')
    expect(encodeReply(null)).toBe('$-1\r\n')
    expect(encodeReply(['a', 1, null])).toBe('*3\r\n$1\r\na\r\n:1\r\n$-1\r\n')
  })

  it('measures bulk strings in bytes, not characters', () => {
    expect(encodeReply('é')).toBe('$2\r\né\r\n')
  })
})

describe('RespParser', () => {
  it('parses every value type', () => {
    const parser = new RespParser()
    parser.feed(Buffer.from('+OK\r\n-ERR bad\r\n:-7\r\n$3\r\nfoo\r\n$-1\r\n*2\r\n:1\r\n*1\r\n+x\r\n'))

    expect(parser.nextValue()).toBe('OK')
    const error = parser.nextValue()
    expect(error).toBeInstanceOf(RespError)
    expect((error as RespError).message).toBe('ERR bad')
    expect(parser.nextValue()).toBe(-7)
    expect(parser.nextValue()).toBe('foo')
    expect(parser.nextValue()).toBeNull()
    expect(parser.nextValue()).toEqual([1, ['x']])
    expect(parser.nextValue()).toBeUndefined()
  })

  it('round-trips a command', () => {
    const parser = new RespParser()
    parser.feed(Buffer.from(encodeCommand(['SET', 'key', 'line\r\nbreak'])))
    expect(parser.nextCommand()).toEqual(['SET', 'key', 'line\r\nbreak'])
  })

  it('waits for the rest of a command split across chunks', () => {
    const bytes = Buffer.from(encodeCommand(['SET', 'greeting', 'hello world']))
    const parser = new RespParser()

    // Feed one byte at a time: nothing is returned until the last byte.
    for (let i = 0; i < bytes.length - 1; i++) {
      parser.feed(bytes.subarray(i, i + 1))
      expect(parser.nextCommand()).toBeUndefined()
    }
    parser.feed(bytes.subarray(bytes.length - 1))
    expect(parser.nextCommand()).toEqual(['SET', 'greeting', 'hello world'])
    expect(parser.pendingBytes).toBe(0)
  })

  it('splits pipelined commands that arrive in one chunk', () => {
    const parser = new RespParser()
    parser.feed(Buffer.from(encodeCommand(['PING']) + encodeCommand(['GET', 'a']) + '*1\r\n$4\r\nPI'))

    expect(parser.nextCommand()).toEqual(['PING'])
    expect(parser.nextCommand()).toEqual(['GET', 'a'])
    expect(parser.nextCommand()).toBeUndefined()
    expect(parser.pendingBytes).toBeGreaterThan(0)
  })

  it('accepts inline commands', () => {
    const parser = new RespParser()
    parser.feed(Buffer.from('SET  k   v\r\n\r\nPING\n'))

    expect(parser.nextCommand()).toEqual(['SET', 'k', 'v'])
    expect(parser.nextCommand()).toEqual([])
    expect(parser.nextCommand()).toEqual(['PING'])
  })

  it('keeps 64-bit integers exact', () => {
    const parser = new RespParser()
    parser.feed(Buffer.from(':9223372036854775807\r\n'))
    expect(parser.nextValue()).toBe(9223372036854775807n)
  })

  it('rejects malformed input', () => {
    const parser = new RespParser()
    parser.feed(Buffer.from('*1\r\n$x\r\n'))
    expect(() => parser.nextCommand()).toThrow(ProtocolError)
  })
})
