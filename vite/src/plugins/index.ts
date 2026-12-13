// The order of the plugins is part of the design. Each one expects the code
// in the shape the previous ones left it:
//
//   user 'pre' plugins          see the source before Vite touches it
//   resolve                     the first plugin to answer resolveId wins
//   css, typescript, json,      turn every kind of file into JavaScript
//   asset
//   user plugins                see JavaScript (types already stripped)
//   define                      replace import.meta.env.* and friends
//   html                        dev: add the client; build: HTML in and out
//   user 'post' plugins
//   import analysis (dev only)  last: it must see the final imports

import type { ResolvedConfig } from '../config.ts'
import type { Plugin } from '../plugin.ts'
import { assetPlugin } from './asset.ts'
import { cssPlugin } from './css.ts'
import { definePlugin } from './define.ts'
import { htmlPlugin } from './html.ts'
import { importAnalysisPlugin } from './importAnalysis.ts'
import { jsonPlugin } from './json.ts'
import { resolvePlugin } from './resolve.ts'
import { typescriptPlugin } from './typescript.ts'

export function resolvePlugins(
  config: ResolvedConfig,
  prePlugins: Plugin[],
  normalPlugins: Plugin[],
  postPlugins: Plugin[],
): Plugin[] {
  return [
    ...prePlugins,
    resolvePlugin(config),
    cssPlugin(config),
    typescriptPlugin(config.command),
    jsonPlugin(),
    assetPlugin(config),
    ...normalPlugins,
    definePlugin(config),
    htmlPlugin(config),
    ...postPlugins,
    ...(config.command === 'serve' ? [importAnalysisPlugin(config)] : []),
  ]
}
