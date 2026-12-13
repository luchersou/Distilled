// What the bundler takes and what it gives back, shaped like Rollup's own.

import type { Plugin } from '../plugin.ts'

export interface RollupOptions {
  /** One entry, a list, or names to entries: `{ index: '/app/index.html' }`. */
  input: string | string[] | Record<string, string>
  plugins?: readonly Plugin[]
  external?: (source: string) => boolean
  /**
   * File name patterns with `[name]`, `[hash]` and `[extname]`. Rollup takes
   * them in `generate()`; here they come up front, so that a file emitted
   * while modules load already knows its final name.
   */
  output?: {
    entryFileNames?: string
    chunkFileNames?: string
    assetFileNames?: string
  }
}

export interface OutputChunk {
  type: 'chunk'
  fileName: string
  name: string
  code: string
  isEntry: boolean
  isDynamicEntry: boolean
  /** The module this chunk stands for, when it is an entry. */
  facadeModuleId: string | null
  /** Every module assigned to the chunk, in execution order. */
  moduleIds: string[]
  /** Chunks imported statically / by `import()`. */
  imports: string[]
  dynamicImports: string[]
  exports: string[]
}

export interface OutputAsset {
  type: 'asset'
  fileName: string
  source: string | Uint8Array
}

export type OutputBundle = Record<string, OutputChunk | OutputAsset>
