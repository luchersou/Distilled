/**
 * A minimal client, used by the tests and the example. It speaks plain RESP
 * over TCP, so it would work against a real Redis server too.
 *
 * Redis replies in the same order commands were sent, so the client needs
 * no request ids: it keeps a FIFO of pending promises and resolves the
 * oldest one for each reply. That same property is what makes pipelining
 * work — send many commands, then read many replies.
 */
import { connect, type Socket } from 'node:net'
import { RespError, RespParser, type RespValue } from './protocol/resp-parser.ts'
import { encodeCommand } from './protocol/resp-writer.ts'

interface Pending {
  resolve(value: RespValue): void
  reject(error: Error): void
}

type MessageListener = (channel: string, message: string) => void

export class RedisClient {
  readonly #socket: Socket
  readonly #parser = new RespParser()
  readonly #pending: Pending[] = []
  #onMessage: MessageListener | undefined

  private constructor(socket: Socket) {
    this.#socket = socket
    socket.on('data', (chunk: Buffer) => this.#onData(chunk))
  }

  static connect(port: number, host = '127.0.0.1'): Promise<RedisClient> {
    return new Promise((resolve, reject) => {
      const socket = connect(port, host, () => resolve(new RedisClient(socket)))
      socket.once('error', reject)
    })
  }

  /** Sends one command. Error replies reject the promise with a RespError. */
  send(...argv: Array<string | number>): Promise<RespValue> {
    this.#socket.write(encodeCommand(argv.map(String)))
    return this.#expectReply()
  }

  /** Sends many commands in a single write, then collects their replies. */
  pipeline(commands: ReadonlyArray<ReadonlyArray<string | number>>): Promise<RespValue[]> {
    this.#socket.write(commands.map((argv) => encodeCommand(argv.map(String))).join(''))
    return Promise.all(commands.map(() => this.#expectReply().catch((error: unknown) => error as RespError)))
  }

  /**
   * SUBSCRIBE produces one confirmation per channel, and then messages arrive
   * with no request at all. Messages are routed to `onMessage`.
   */
  subscribe(channels: ReadonlyArray<string>, onMessage: MessageListener): Promise<RespValue[]> {
    this.#onMessage = onMessage
    this.#socket.write(encodeCommand(['SUBSCRIBE', ...channels]))
    return Promise.all(channels.map(() => this.#expectReply()))
  }

  close(): Promise<void> {
    return new Promise((resolve) => this.#socket.end(resolve))
  }

  #expectReply(): Promise<RespValue> {
    return new Promise((resolve, reject) => this.#pending.push({ resolve, reject }))
  }

  #onData(chunk: Buffer): void {
    this.#parser.feed(chunk)
    for (let value = this.#parser.nextValue(); value !== undefined; value = this.#parser.nextValue()) {
      if (this.#onMessage && Array.isArray(value) && value[0] === 'message') {
        this.#onMessage(value[1] as string, value[2] as string)
        continue
      }
      const pending = this.#pending.shift()
      if (value instanceof RespError) pending?.reject(value)
      else pending?.resolve(value)
    }
  }
}
