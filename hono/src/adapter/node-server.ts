/**
 * Runs a Hono app on Node's `http` module.
 *
 * The app only speaks Web Standards (`Request` in, `Response` out), while
 * Node's server hands out its own `IncomingMessage` / `ServerResponse`. An
 * adapter is nothing more than a translation between the two, and this is
 * the only runtime-specific code in the whole model. Other runtimes
 * (Workers, Deno, Bun) call `app.fetch` directly and need no adapter at all.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

interface FetchApp {
  fetch(request: Request): Promise<Response>
}

export interface ServeOptions {
  readonly port?: number
  readonly hostname?: string
}

export function serve(app: FetchApp, options: ServeOptions = {}, onListen?: (info: AddressInfo) => void): Server {
  const server = createServer(async (incoming, outgoing) => {
    try {
      const response = await app.fetch(await toRequest(incoming))
      await writeResponse(response, outgoing)
    } catch (error) {
      console.error(error)
      outgoing.writeHead(500).end()
    }
  })
  server.listen(options.port ?? 3000, options.hostname, () => {
    onListen?.(server.address() as AddressInfo)
  })
  return server
}

async function toRequest(incoming: IncomingMessage): Promise<Request> {
  const url = new URL(incoming.url ?? '/', `http://${incoming.headers.host ?? 'localhost'}`)
  const headers = new Headers()
  for (const [name, value] of Object.entries(incoming.headers)) {
    if (value === undefined) continue
    for (const item of Array.isArray(value) ? value : [value]) headers.append(name, item)
  }

  const method = incoming.method ?? 'GET'
  // Buffering the whole body keeps this simple; the real adapter streams it.
  let body: Buffer | undefined
  if (method !== 'GET' && method !== 'HEAD') {
    const chunks: Buffer[] = []
    for await (const chunk of incoming) chunks.push(chunk as Buffer)
    body = Buffer.concat(chunks)
  }
  return new Request(url, { method, headers, body })
}

async function writeResponse(response: Response, outgoing: ServerResponse): Promise<void> {
  outgoing.statusCode = response.status
  response.headers.forEach((value, name) => outgoing.setHeader(name, value))
  outgoing.end(Buffer.from(await response.arrayBuffer()))
}
