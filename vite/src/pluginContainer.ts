// The plugin container runs one hook across all plugins, with Rollup's rules
// for combining their answers:
//
//   resolveId, load   first plugin to return something wins
//   transform         chained: each plugin gets the previous one's output
//   buildStart        every plugin, in parallel
//
// The dev server owns one container for its whole life and calls it per
// request. The bundler creates one per build. Same plugins, same rules: that
// is why a plugin written for one works in the other.

import type { Plugin, PluginContext, ResolvedId } from './plugin.ts'

export interface PluginContainer {
  buildStart(): Promise<void>
  resolveId(source: string, importer?: string): Promise<ResolvedId | null>
  load(id: string): Promise<string | null>
  transform(code: string, id: string): Promise<string>
  /** The `this` handed to hooks called from outside, such as renderChunk. */
  context: PluginContext
}

export function createPluginContainer(
  plugins: readonly Plugin[],
  emitFile: PluginContext['emitFile'] = () => {
    throw new Error('emitFile is only available during the build')
  },
): PluginContainer {
  const context: PluginContext = {
    resolve: (source, importer) => container.resolveId(source, importer),
    emitFile,
    warn: (message) => console.warn(`[vite] warning: ${message}`),
    error: (message) => {
      throw new Error(message)
    },
  }

  const container: PluginContainer = {
    context,

    async buildStart() {
      await Promise.all(plugins.map((plugin) => plugin.buildStart?.call(context)))
    },

    async resolveId(source, importer) {
      for (const plugin of plugins) {
        const result = await plugin.resolveId?.call(context, source, importer)
        if (result) return typeof result === 'string' ? { id: result } : result
      }
      return null
    },

    async load(id) {
      for (const plugin of plugins) {
        const result = await plugin.load?.call(context, id)
        if (result != null) return result
      }
      return null
    },

    async transform(code, id) {
      for (const plugin of plugins) {
        if (!plugin.transform) continue
        try {
          const result = await plugin.transform.call(context, code, id)
          if (result != null) code = result
        } catch (error) {
          // Name the plugin and the file: the first thing anyone needs to know.
          const e = error as Error
          if (!e.message.startsWith('[plugin ')) e.message = `[plugin ${plugin.name}] ${id}: ${e.message}`
          throw e
        }
      }
      return code
    },
  }
  return container
}
