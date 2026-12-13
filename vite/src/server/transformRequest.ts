// One request, one module: resolve the URL, load the file, run every
// transform. Nothing is bundled and nothing else is read: a page with a
// thousand modules costs only the modules it actually imports, and an edit
// costs one file. The result is cached on the module graph until the file
// changes.

import fs from 'node:fs'
import { cleanUrl, getHash, isDirectCSSRequest, removeTimestampQuery } from '../utils.ts'
import type { ViteDevServer } from './index.ts'

export interface TransformResult {
  code: string
  etag: string
}

export function transformRequest(url: string, server: ViteDevServer): Promise<TransformResult | null> {
  url = removeTimestampQuery(url)
  // The same module asked for twice at once is transformed once.
  const pending = server._pendingRequests.get(url)
  if (pending) return pending
  const request = doTransform(url, server).finally(() => server._pendingRequests.delete(url))
  server._pendingRequests.set(url, request)
  return request
}

async function doTransform(url: string, server: ViteDevServer): Promise<TransformResult | null> {
  const { pluginContainer, moduleGraph } = server
  const cached = moduleGraph.getModuleByUrl(url)?.transformResult
  if (cached) return cached

  // The module exists before its transform runs: import analysis fills in its edges.
  const mod = await moduleGraph.ensureEntryFromUrl(url)
  const id = mod.id!
  let code = await pluginContainer.load(id)
  if (code == null) {
    const file = cleanUrl(id)
    if (!fs.existsSync(file)) return null
    code = fs.readFileSync(file, 'utf8')
  }

  if (isDirectCSSRequest(url)) mod.isSelfAccepting = true // a <link> is swapped in place
  code = await pluginContainer.transform(code, id)

  const result = { code, etag: `W/"${code.length}-${getHash(code)}"` }
  mod.transformResult = result
  return result
}
