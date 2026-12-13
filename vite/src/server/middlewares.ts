// The dev server's request pipeline: a tiny connect-style middleware stack.
//
//   transform   JS, TS, CSS and anything imported from JS (`?import`):
//               through the plugins, with ETags for 304s
//   static      files under the root, as they are (images, fonts)
//   index.html  the page, through the plugins' transformIndexHtml

import fs from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import path from 'node:path'
import {
  cleanUrl,
  injectQuery,
  isCSSRequest,
  isDirectCSSRequest,
  isFile,
  isImportRequest,
  isJSRequest,
} from '../utils.ts'
import type { ViteDevServer } from './index.ts'

export type Next = (error?: unknown) => void
export type Middleware = (req: IncomingMessage, res: ServerResponse, next: Next) => void | Promise<void>

export interface Connect {
  use(middleware: Middleware): void
  handle(req: IncomingMessage, res: ServerResponse): void
}

export function createApp(): Connect {
  const stack: Middleware[] = []
  return {
    use: (middleware) => void stack.push(middleware),
    handle(req, res) {
      let index = 0
      const next: Next = (error) => {
        if (error) {
          res.statusCode = 500
          res.end(String((error as Error).message ?? error))
          console.error(`[vite] ${(error as Error).message ?? error}`)
          return
        }
        const middleware = stack[index++]
        if (!middleware) {
          res.statusCode = 404
          res.end()
          return
        }
        Promise.resolve(middleware(req, res, next)).catch(next)
      }
      next()
    },
  }
}

const MIME: Record<string, string> = {
  '.html': 'text/html',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain',
}

export function transformMiddleware(server: ViteDevServer): Middleware {
  return async (req, res, next) => {
    let url = decodeURI(req.url!)
    if (req.method !== 'GET' || !(isJSRequest(url) || isImportRequest(url) || isCSSRequest(url))) return next()
    // A stylesheet not imported from JS came from a <link>: it stays CSS.
    if (isCSSRequest(url) && !isImportRequest(url)) url = injectQuery(url, 'direct')

    // The browser already has this version: answer without transforming anything.
    const etag = server.moduleGraph.getModuleByUrl(url)?.transformResult?.etag
    if (etag && req.headers['if-none-match'] === etag) {
      res.statusCode = 304
      return void res.end()
    }

    const result = await server.transformRequest(url)
    if (!result) return next()
    res.setHeader('Content-Type', isDirectCSSRequest(url) ? 'text/css' : 'text/javascript')
    res.setHeader('ETag', result.etag)
    // Pre-bundled deps change only when their ?v= does: cache them for good.
    const immutable = url.includes('/node_modules/.vite/deps/') && /[?&]v=/.test(url)
    res.setHeader('Cache-Control', immutable ? 'max-age=31536000,immutable' : 'no-cache')
    res.end(result.code)
  }
}

export function staticMiddleware(server: ViteDevServer): Middleware {
  return (req, res, next) => {
    const file = path.join(server.config.root, decodeURI(cleanUrl(req.url!)))
    if (!file.startsWith(path.resolve(server.config.root)) || !isFile(file) || file.endsWith('.html')) return next()
    res.setHeader('Content-Type', MIME[path.extname(file)] ?? 'application/octet-stream')
    fs.createReadStream(file).pipe(res)
  }
}

export function indexHtmlMiddleware(server: ViteDevServer): Middleware {
  return async (req, res, next) => {
    let url = cleanUrl(req.url!)
    if (url.endsWith('/')) url += 'index.html'
    const file = path.join(server.config.root, decodeURI(url))
    if (!url.endsWith('.html') || !isFile(file)) return next()
    const html = await server.transformIndexHtml(url, fs.readFileSync(file, 'utf8'))
    res.setHeader('Content-Type', 'text/html')
    res.setHeader('Cache-Control', 'no-cache')
    res.end(html)
  }
}
