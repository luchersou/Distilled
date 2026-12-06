/**
 * Runs the server from the command line, like `redis-server`:
 *
 *   node src/main.ts [--port 6379] [--appendonly path/to/file.aof]
 *
 * Any Redis client, including `redis-cli`, can then connect to it.
 */
import { parseArgs } from 'node:util'
import { RedisServer } from './server.ts'

const { values } = parseArgs({
  options: {
    port: { type: 'string', default: '6379' },
    appendonly: { type: 'string' },
  },
})

const server = new RedisServer({ port: Number(values.port), aofPath: values.appendonly })
const address = await server.listen()
console.log(`Ready to accept connections on ${address.address}:${address.port}`)

process.on('SIGINT', async () => {
  await server.close()
  process.exit(0)
})
