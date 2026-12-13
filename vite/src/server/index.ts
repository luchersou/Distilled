// `createServer()`: the dev server. It owns one plugin container and one
// module graph for its whole life, serves modules one request at a time,
// watches the files, and tells the browser what changed.
//
//   browser ──GET /src/app.ts──► transform middleware ──► transformRequest
//                                                          resolveId → load → transform
//                                                          (import analysis fills the graph)
//   file watcher ──change──► handleHMRUpdate ──► module graph walk ──► ws: update / full-reload

import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { type ResolvedConfig, type UserConfig, resolveConfig } from '../config.ts'
import { type DepsOptimizer, createDepsOptimizer } from '../optimizer/index.ts'
import { type PluginContainer, createPluginContainer } from '../pluginContainer.ts'
import { normalizePath } from '../utils.ts'
import { handleHMRUpdate } from './hmr.ts'
import { type Connect, createApp, indexHtmlMiddleware, staticMiddleware, transformMiddleware } from './middlewares.ts'
import { ModuleGraph } from './moduleGraph.ts'
import { type TransformResult, transformRequest } from './transformRequest.ts'
import { type WebSocketServer, createWebSocketServer } from './ws.ts'

export interface ViteDevServer {
  config: ResolvedConfig
  pluginContainer: PluginContainer
  moduleGraph: ModuleGraph
  middlewares: Connect
  httpServer: http.Server
  ws: WebSocketServer
  /** Emits `change` with an absolute path: from the file system, or by hand. */
  watcher: EventEmitter
  depsOptimizer: DepsOptimizer | null
  /** `http://localhost:5173/` once listening. */
  url: string | null
  transformRequest(url: string): Promise<TransformResult | null>
  transformIndexHtml(url: string, html: string): Promise<string>
  listen(port?: number): Promise<ViteDevServer>
  close(): Promise<void>
  _pendingRequests: Map<string, Promise<TransformResult | null>>
}

const IGNORED = /[\\/](?:node_modules|\.git|dist)(?:[\\/]|$)/

export async function createServer(inlineConfig: UserConfig = {}): Promise<ViteDevServer> {
  const config = await resolveConfig(inlineConfig, 'serve')
  const pluginContainer = createPluginContainer(config.plugins)
  const moduleGraph = new ModuleGraph((url) => pluginContainer.resolveId(url))
  const middlewares = createApp()
  const httpServer = http.createServer((req, res) => middlewares.handle(req, res))
  const ws = createWebSocketServer(httpServer)

  // fs.watch fires several events per save: wait for the file to settle.
  const watcher = new EventEmitter()
  const timers = new Map<string, NodeJS.Timeout>()
  const fsWatcher = config.server.watch
    ? fs.watch(config.root, { recursive: true }, (_event, filename) => {
        if (!filename || IGNORED.test(`/${filename}`)) return
        const file = normalizePath(path.join(config.root, filename))
        clearTimeout(timers.get(file))
        timers.set(file, setTimeout(() => watcher.emit('change', file), 30))
      })
    : null

  const server: ViteDevServer = {
    config,
    pluginContainer,
    moduleGraph,
    middlewares,
    httpServer,
    ws,
    watcher,
    depsOptimizer: null,
    url: null,
    _pendingRequests: new Map(),
    transformRequest: (url) => transformRequest(url, server),
    async transformIndexHtml(url, html) {
      for (const plugin of config.plugins) {
        const result = await plugin.transformIndexHtml?.(html, { path: url })
        if (typeof result === 'string') html = result
      }
      return html
    },
    async listen(port = config.server.port) {
      // A port in use: try the next one, as Vite does.
      for (;;) {
        try {
          await new Promise<void>((resolve, reject) => {
            httpServer.once('error', reject)
            httpServer.listen(port, config.server.host, () => {
              httpServer.off('error', reject)
              resolve()
            })
          })
          break
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error
          port++
        }
      }
      server.url = `http://${config.server.host}:${(httpServer.address() as AddressInfo).port}/`
      config.logger.info(`  ➜  Local: ${server.url}`)
      return server
    },
    async close() {
      fsWatcher?.close()
      for (const timer of timers.values()) clearTimeout(timer)
      ws.close()
      httpServer.closeAllConnections()
      await new Promise((resolve) => httpServer.close(resolve))
    },
  }

  watcher.on('change', (file: string) => {
    handleHMRUpdate(file, server).catch((error) => console.error(`[vite] hmr error: ${error.message}`))
  })

  if (!config.optimizeDeps.disabled) server.depsOptimizer = createDepsOptimizer(config, server)
  for (const plugin of config.plugins) plugin.configureServer?.(server)
  middlewares.use(transformMiddleware(server))
  middlewares.use(staticMiddleware(server))
  middlewares.use(indexHtmlMiddleware(server))

  await pluginContainer.buildStart()
  await server.depsOptimizer?.init()
  return server
}
