// `vite build`: the same plugins, run by the bundler over the whole graph,
// starting from index.html. The output goes to dist/, with content hashes in
// every file name under assets/, so a server can cache them forever.

import fs from 'node:fs'
import path from 'node:path'
import { type UserConfig, resolveConfig } from './config.ts'
import { rollup } from './rollup/index.ts'
import type { OutputBundle } from './rollup/types.ts'

export async function build(inlineConfig: UserConfig = {}): Promise<OutputBundle> {
  const config = await resolveConfig(inlineConfig, 'build')
  const started = Date.now()
  const { assetsDir, outDir, input, external } = config.build
  config.logger.info(`vite building for ${config.mode}...`)

  const bundle = await rollup({
    input,
    plugins: config.plugins,
    external: (source) => external.includes(source),
    output: {
      entryFileNames: `${assetsDir}/[name]-[hash].js`,
      chunkFileNames: `${assetsDir}/[name]-[hash].js`,
      assetFileNames: `${assetsDir}/[name]-[hash][extname]`,
    },
  })
  const output = await bundle.generate()

  fs.rmSync(outDir, { recursive: true, force: true })
  for (const file of Object.values(output)) {
    const target = path.join(outDir, file.fileName)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    const content = file.type === 'chunk' ? file.code : file.source
    fs.writeFileSync(target, content)
    const size = (Buffer.byteLength(content) / 1024).toFixed(2)
    config.logger.info(`${path.posix.relative(config.root, outDir)}/${file.fileName.padEnd(36)} ${size.padStart(8)} kB`)
  }
  config.logger.info(`✓ built in ${Date.now() - started}ms`)
  return output
}
