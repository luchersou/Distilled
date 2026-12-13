// The HMR channel: a WebSocket on the dev server's own port. The server
// pushes JSON messages (connected, update, full-reload, prune); the browser
// never needs to send anything in this model.
//
// Vite uses the `ws` package. This is the protocol by hand (RFC 6455), as
// little of it as a local dev server needs: the handshake, unmasked text
// frames out, and close frames in.

import { createHash } from 'node:crypto'
import type { Server } from 'node:http'
import type { Duplex } from 'node:stream'

export type HMRPayload =
  | { type: 'connected' }
  | { type: 'update'; updates: Update[] }
  | { type: 'full-reload'; path?: string }
  | { type: 'prune'; paths: string[] }

export interface Update {
  type: 'js-update' | 'css-update'
  /** The boundary: the module whose accept callbacks run. */
  path: string
  /** The module to import again: the boundary itself, or one of its imports. */
  acceptedPath: string
  timestamp: number
}

export interface WebSocketServer {
  send(payload: HMRPayload): void
  readonly clients: ReadonlySet<Duplex>
  close(): void
}

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11' // fixed by the RFC

/** One text frame: FIN + opcode 1, then the length in 7, 16 or 64 bits. */
function textFrame(text: string): Buffer {
  const payload = Buffer.from(text)
  const length = payload.length
  const header =
    length < 126 ? Buffer.from([0x81, length])
    : length < 65536 ? Buffer.from([0x81, 126, length >> 8, length & 0xff])
    : Buffer.concat([Buffer.from([0x81, 127]), (() => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(length)); return b })()])
  return Buffer.concat([header, payload])
}

export function createWebSocketServer(httpServer: Server): WebSocketServer {
  const clients = new Set<Duplex>()

  httpServer.on('upgrade', (req, socket) => {
    if (req.headers['sec-websocket-protocol'] !== 'vite-hmr') return socket.destroy()
    const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}${GUID}`).digest('base64')
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\nConnection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\nSec-WebSocket-Protocol: vite-hmr\r\n\r\n`,
    )
    clients.add(socket)
    socket.write(textFrame(JSON.stringify({ type: 'connected' })))
    socket.on('data', (data: Buffer) => {
      // Opcode 8 is close: answer with a close frame and hang up.
      if ((data[0]! & 0x0f) === 0x8) socket.end(Buffer.from([0x88, 0]))
    })
    socket.on('close', () => clients.delete(socket))
    socket.on('error', () => clients.delete(socket))
  })

  return {
    clients,
    send(payload) {
      const frame = textFrame(JSON.stringify(payload))
      for (const client of clients) client.write(frame)
    },
    close() {
      for (const client of clients) client.destroy()
      clients.clear()
    },
  }
}
