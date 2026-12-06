import { connect } from 'node:net'
import { RedisClient, RedisServer, type RedisServerOptions } from '../src/index.ts'

/** Starts a server on a free port with a controllable clock. */
export async function startServer(options: RedisServerOptions = {}) {
  const clock = { now: 1_700_000_000_000 }
  const server = new RedisServer({ port: 0, now: () => clock.now, ...options })
  const { port } = await server.listen()
  const clients: RedisClient[] = []

  return {
    server,
    clock,
    port,
    async connect(): Promise<RedisClient> {
      const client = await RedisClient.connect(port)
      clients.push(client)
      return client
    },
    async stop(): Promise<void> {
      await Promise.all(clients.map((client) => client.close()))
      await server.close()
    },
  }
}

/** Writes raw bytes (in several chunks, with pauses) and returns everything the server sent back. */
export function rawExchange(port: number, chunks: string[], expectedLength: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let received = ''
    const socket = connect(port, '127.0.0.1', async () => {
      for (const chunk of chunks) {
        socket.write(chunk)
        await new Promise((r) => setTimeout(r, 10))
      }
    })
    socket.on('data', (data) => {
      received += data.toString()
      if (received.length >= expectedLength) {
        socket.end()
        resolve(received)
      }
    })
    socket.on('error', reject)
  })
}
