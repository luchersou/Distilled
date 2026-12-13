// `rollup(options)` → `bundle.generate()`: the bundler Vite builds with.
// Its phases, each in its own file:
//
//   graph.ts    load and transform every module through the plugins, link
//               imports to exports, tree-shake
//   chunk.ts    split into chunks, give names, render
//   here        file names and hashes, then the plugins' last word
//               (renderChunk, generateBundle)

import fs from 'node:fs'
import path from 'node:path'
import { createPluginContainer } from '../pluginContainer.ts'
import { normalizePath } from '../utils.ts'
import {
  createChunks,
  deconflict,
  fileNameFor,
  linkChunks,
  renderChunk,
  renderModules,
  resolvePlaceholders,
} from './chunk.ts'
import { Graph } from './graph.ts'
import type { OutputAsset, OutputBundle, OutputChunk, RollupOptions } from './types.ts'

export type { OutputAsset, OutputBundle, OutputChunk, RollupOptions } from './types.ts'

export interface RollupBuild {
  /** Every module that went into the bundle: what a watcher would watch. */
  watchFiles: string[]
  /** Render the output. Call it once: rendering renames the graph's variables. */
  generate(): Promise<OutputBundle>
  write(dir: string): Promise<OutputBundle>
}

function normalizeInput(input: RollupOptions['input']): { name: string; id: string }[] {
  const named = (id: string) => ({ name: path.basename(id).replace(/\.[^.]*$/, ''), id })
  if (typeof input === 'string') return [named(input)]
  if (Array.isArray(input)) return input.map(named)
  return Object.entries(input).map(([name, id]) => ({ name, id }))
}

/** The deepest directory holding every module: chunk comments are relative to it. */
function commonDir(ids: string[]): string {
  const parts = ids.map((id) => path.posix.dirname(id).split('/'))
  const common: string[] = []
  for (let i = 0; parts.every((p) => p[i] !== undefined && p[i] === parts[0]![i]); i++) common.push(parts[0]![i]!)
  return common.join('/') || '/'
}

export async function rollup(options: RollupOptions): Promise<RollupBuild> {
  const output = {
    entryFileNames: '[name].js',
    chunkFileNames: '[name]-[hash].js',
    assetFileNames: 'assets/[name]-[hash][extname]',
    ...options.output,
  }

  // Files plugins emit: while modules load, they wait here for the bundle.
  const emitted: OutputBundle = {}
  let bundle: OutputBundle | null = null
  const emitFile = ({ name, source }: { name: string; source: string | Uint8Array }) => {
    const ext = path.extname(name)
    const fileName = fileNameFor(output.assetFileNames, path.basename(name, ext), source, ext)
    const asset: OutputAsset = { type: 'asset', fileName, source }
    ;(bundle ?? emitted)[fileName] = asset
    return fileName
  }

  const container = createPluginContainer(options.plugins ?? [], emitFile)
  await container.buildStart()
  const inputs = normalizeInput(options.input)
  const entryIds = await Promise.all(
    inputs.map(async ({ id }) => {
      const resolved = await container.resolveId(id, undefined)
      if (!resolved) throw new Error(`Could not resolve entry module "${id}"`)
      return resolved.id
    }),
  )

  const graph = new Graph(container, options.external)
  const { entries, dynamicEntries, ordered } = await graph.build(entryIds)

  const build: RollupBuild = {
    watchFiles: [...graph.modules.keys()],

    async generate() {
      const chunkOf = createChunks(
        inputs.map(({ name }, i) => ({ name, module: entries[i]! })),
        dynamicEntries,
        ordered,
      )
      deconflict(graph, ordered)
      let chunks = [...new Set(chunkOf.values())]
      linkChunks(chunks, chunkOf)
      const root = commonDir(entryIds.map(normalizePath))
      for (const chunk of chunks) renderModules(chunk, chunkOf, root)

      // A chunk left empty by tree shaking is not written, unless it is an entry.
      chunks = chunks.filter((c) => c.isEntry || c.isDynamicEntry || c.body)
      for (const chunk of chunks) {
        for (const dep of chunk.dependencies) if (!chunks.includes(dep)) chunk.dependencies.delete(dep)
      }

      // Hash each chunk's code, then put the final file names where the placeholders were.
      const codes = new Map(chunks.map((chunk) => [chunk, renderChunk(chunk)]))
      for (const chunk of chunks) {
        const pattern = chunk.isEntry ? output.entryFileNames : output.chunkFileNames
        chunk.fileName = fileNameFor(pattern, chunk.name, codes.get(chunk)!)
      }

      bundle = { ...emitted }
      for (const chunk of chunks) {
        const outputChunk: OutputChunk = {
          type: 'chunk',
          fileName: chunk.fileName,
          name: chunk.name,
          code: resolvePlaceholders(codes.get(chunk)!, chunk, chunks),
          isEntry: chunk.isEntry,
          isDynamicEntry: chunk.isDynamicEntry,
          facadeModuleId: chunk.entryModule?.id ?? null,
          moduleIds: chunk.modules.map((m) => m.id),
          imports: [...chunk.dependencies].map((c) => c.fileName),
          dynamicImports: [...chunk.dynamicImports].map((c) => c.fileName),
          exports: chunk.entryModule && !chunk.entryModule.isCommonJS ? chunk.entryModule.getExportNames() : [],
        }
        for (const plugin of options.plugins ?? []) {
          const code = await plugin.renderChunk?.call(container.context, outputChunk.code, outputChunk)
          if (code != null) outputChunk.code = code
        }
        bundle[chunk.fileName] = outputChunk
      }
      for (const plugin of options.plugins ?? []) await plugin.generateBundle?.call(container.context, bundle)
      return bundle
    },

    async write(dir) {
      const result = await build.generate()
      for (const file of Object.values(result)) {
        const target = path.join(dir, file.fileName)
        fs.mkdirSync(path.dirname(target), { recursive: true })
        fs.writeFileSync(target, file.type === 'chunk' ? file.code : file.source)
      }
      return result
    },
  }
  return build
}
