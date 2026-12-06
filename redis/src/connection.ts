/**
 * Server-side state of one client connection (Redis's `client` struct).
 *
 * Besides the socket, a connection carries state that changes how its
 * commands are handled: which database it has SELECTed, whether it is inside
 * MULTI (commands get queued instead of run) and which channels it is
 * subscribed to (only pub/sub commands are allowed then).
 *
 * Replies are not written to the socket immediately. They accumulate in a
 * per-client buffer and are flushed once per batch of input (see the server),
 * so a pipeline of 100 commands costs one write instead of 100.
 */
import { RespParser } from './protocol/resp-parser.ts'
import { encodeReply, type Reply } from './protocol/resp-writer.ts'

export interface MultiState {
  readonly queue: string[][]
  /** A command failed to queue (unknown, wrong arity): EXEC must refuse to run. */
  aborted: boolean
}

let nextId = 1

export class Connection {
  readonly id = nextId++
  readonly parser = new RespParser()
  dbIndex = 0
  multi: MultiState | undefined
  readonly subscriptions = new Set<string>()

  readonly #send: (data: string) => void
  readonly #onPendingWrite: (connection: Connection) => void
  #replyBuffer: string[] = []

  /**
   * @param send writes bytes to the peer (a socket, or nothing for the AOF loader)
   * @param onPendingWrite tells the server this connection has replies to flush
   */
  constructor(send: (data: string) => void, onPendingWrite: (connection: Connection) => void = () => {}) {
    this.#send = send
    this.#onPendingWrite = onPendingWrite
  }

  write(reply: Reply): void {
    this.#replyBuffer.push(encodeReply(reply))
    this.#onPendingWrite(this)
  }

  flush(): void {
    if (this.#replyBuffer.length === 0) return
    this.#send(this.#replyBuffer.join(''))
    this.#replyBuffer = []
  }
}
