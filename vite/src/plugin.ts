// The plugin interface. Vite's central design decision: a plugin is a Rollup
// plugin (resolveId, load, transform, renderChunk, generateBundle) with a few
// extra hooks for the dev server. The same plugins run in both commands: in
// dev, the server calls the Rollup hooks one module at a time, as the browser
// asks for each one; in the build, the bundler calls them for the whole graph.

import type { ResolvedConfig, UserConfig } from './config.ts'
import type { OutputBundle, OutputChunk } from './rollup/types.ts'
import type { ModuleNode } from './server/moduleGraph.ts'
import type { ViteDevServer } from './server/index.ts'

export interface ResolvedId {
  id: string
  /** Leave the import as it is in the output (build only). */
  external?: boolean
  /** `false` when the package.json says `"sideEffects": false`. */
  moduleSideEffects?: boolean
}

type Awaitable<T> = T | Promise<T>

/** `this` inside the Rollup hooks. */
export interface PluginContext {
  /** Run the resolveId hooks of every plugin, as for an import in `importer`. */
  resolve(source: string, importer?: string): Promise<ResolvedId | null>
  /** Add a file to the output (build only); returns its final file name. */
  emitFile(file: { name: string; source: string | Uint8Array }): string
  warn(message: string): void
  error(message: string): never
}

export interface HmrContext {
  file: string
  timestamp: number
  modules: ModuleNode[]
  server: ViteDevServer
}

export interface Plugin {
  name: string
  /** Order among the user's plugins: before or after Vite's own. */
  enforce?: 'pre' | 'post'
  /** Run only in the dev server or only in the build. */
  apply?: 'serve' | 'build'

  // Vite's own hooks
  config?(config: UserConfig, env: { command: 'serve' | 'build'; mode: string }): UserConfig | void
  configResolved?(config: ResolvedConfig): void
  configureServer?(server: ViteDevServer): void
  transformIndexHtml?(html: string, ctx: { path: string }): Awaitable<string | void>
  handleHotUpdate?(ctx: HmrContext): Awaitable<ModuleNode[] | void>

  // Rollup's hooks
  buildStart?(this: PluginContext): Awaitable<void>
  resolveId?(
    this: PluginContext,
    source: string,
    importer: string | undefined,
  ): Awaitable<string | ResolvedId | null | undefined | void>
  load?(this: PluginContext, id: string): Awaitable<string | null | undefined | void>
  transform?(this: PluginContext, code: string, id: string): Awaitable<string | null | undefined | void>
  renderChunk?(this: PluginContext, code: string, chunk: OutputChunk): Awaitable<string | null | void>
  generateBundle?(this: PluginContext, bundle: OutputBundle): Awaitable<void>
}
