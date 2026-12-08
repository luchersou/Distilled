/**
 * A Node.js `http` server for a router: the "standalone" adapter.
 *
 * An adapter only translates. Node's `IncomingMessage` becomes a Fetch
 * `Request`, the handler runs, and the `Response` is written back to the
 * `ServerResponse`, streaming its body so that SSE events go out as they
 * are produced. When the socket closes early, the request's signal aborts,
 * which ends a running subscription.
 */
import http from 'node:http'
import { fetchRequestHandler, type FetchHandlerOptions } from '../http.ts'
import type { AnyRouter } from '../router.ts'

export type HTTPHandlerOptions<TRouter extends AnyRouter> = Omit<FetchHandlerOptions<TRouter>, 'req' | 'endpoint'> & {
  /** Where the router is mounted. Defaults to `/`. */
  basePath?: string
}

export function createHTTPHandler<TRouter extends AnyRouter>(opts: HTTPHandlerOptions<TRouter>) {
  return async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    const abort = new AbortController()
    res.once('close', () => {
      if (!res.writableFinished) abort.abort()
    })

    const headers = new Headers()
    for (const [key, value] of Object.entries(req.headers)) {
      if (value !== undefined) headers.set(key, Array.isArray(value) ? value.join(', ') : value)
    }
    const method = req.method ?? 'GET'
    let body: Buffer | undefined
    if (method !== 'GET' && method !== 'HEAD') {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk as Buffer)
      body = Buffer.concat(chunks)
    }
    const request = new Request(new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`), {
      method,
      headers,
      body: body ? new Uint8Array(body) : null,
      signal: abort.signal,
    })

    const response = await fetchRequestHandler({ ...opts, req: request, endpoint: opts.basePath ?? '/' })

    res.statusCode = response.status
    for (const [key, value] of response.headers) res.setHeader(key, value)
    if (!response.body) {
      res.end()
      return
    }
    // Flush the headers now: an SSE client waits for them before its first event.
    res.flushHeaders()
    const reader = response.body.getReader()
    abort.signal.addEventListener('abort', () => void reader.cancel())
    try {
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        res.write(value)
      }
    } catch {
      // The client went away mid-stream; nothing left to write to.
    }
    res.end()
  }
}

export function createHTTPServer<TRouter extends AnyRouter>(opts: HTTPHandlerOptions<TRouter>): http.Server {
  const handler = createHTTPHandler(opts)
  return http.createServer((req, res) => void handler(req, res))
}
