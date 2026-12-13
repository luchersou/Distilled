import { describe, expect, test } from 'vitest'
import { HMRClient, HMRContext, type Update } from '../src/client/hmr.ts'
import { propagateUpdate } from '../src/server/hmr.ts'
import { ModuleNode } from '../src/server/moduleGraph.ts'
import { connectHMR, createProject, get, startServer, writeFiles } from './helpers.ts'

/** A graph by hand: `importers` maps each module to the modules that import it. */
function graph(spec: Record<string, { importers?: string[]; self?: boolean; accepts?: string[] }>) {
  const nodes = Object.fromEntries(Object.keys(spec).map((url) => [url, new ModuleNode(url)]))
  for (const [url, { importers = [], self = false, accepts = [] }] of Object.entries(spec)) {
    nodes[url]!.isSelfAccepting = self
    for (const importer of importers) nodes[url]!.importers.add(nodes[importer]!)
    for (const dep of accepts) nodes[url]!.acceptedHmrDeps.add(nodes[dep]!)
  }
  return nodes
}
const walk = (node: ModuleNode) => {
  const boundaries: { boundary: ModuleNode; acceptedVia: ModuleNode }[] = []
  const deadEnd = propagateUpdate(node, boundaries)
  return { deadEnd, boundaries: boundaries.map((b) => `${b.boundary.url} via ${b.acceptedVia.url}`) }
}

describe('propagating an update up the graph', () => {
  test('a self-accepting module is its own boundary', () => {
    const g = graph({ '/main': {}, '/style.css': { importers: ['/main'], self: true } })
    expect(walk(g['/style.css']!)).toEqual({ deadEnd: false, boundaries: ['/style.css via /style.css'] })
  })

  test('an importer that accepts the module is the boundary', () => {
    const g = graph({
      '/main': { accepts: ['/app'] },
      '/app': { importers: ['/main'] },
      '/counter': { importers: ['/app'] },
    })
    expect(walk(g['/counter']!)).toEqual({ deadEnd: false, boundaries: ['/main via /app'] })
  })

  test('every path must reach a boundary, or the page reloads', () => {
    const g = graph({
      '/main': { accepts: ['/a'] },
      '/other-entry': {},
      '/a': { importers: ['/main'] },
      '/util': { importers: ['/a', '/other-entry'] },
    })
    expect(walk(g['/util']!).deadEnd).toBe(true)
  })

  test('a cycle with no boundary is a dead end', () => {
    const g = graph({ '/a': { importers: ['/b'] }, '/b': { importers: ['/a'] } })
    expect(walk(g['/a']!).deadEnd).toBe(true)
  })

  test('a module never analyzed stops the walk without a reload', () => {
    const g = graph({ '/main': {}, '/x': { importers: ['/main'] } })
    g['/x']!.isSelfAccepting = undefined
    expect(walk(g['/x']!)).toEqual({ deadEnd: false, boundaries: [] })
  })
})

describe('hot updates over the WebSocket', () => {
  const app = {
    'index.html': `<link rel="stylesheet" href="/base.css"><script type="module" src="/main.ts"></script>`,
    'main.ts': [
      `import { render } from './app.ts'`,
      `import { version } from './version.ts'`,
      `import './style.css'`,
      `render(version)`,
      `import.meta.hot.accept('./app.ts', (next) => next.render(version))`,
    ].join('\n'),
    'app.ts': `import { label } from './label.ts'\nexport const render = (v: number) => label + v`,
    'label.ts': `export const label = 'v'`,
    'version.ts': `export const version: number = 1`,
    'style.css': `h1 { color: red }`,
    'base.css': `body { margin: 0 }`,
  }
  /** Ask for every module, as the browser would when loading the page. */
  async function load(server: Awaited<ReturnType<typeof startServer>>) {
    for (const url of ['/main.ts', '/app.ts', '/label.ts', '/version.ts', '/style.css?import', '/base.css']) {
      await get(server, url)
    }
  }

  test('a change under an accepting importer: an update, and fresh URLs up to the boundary', async () => {
    const root = createProject(app)
    const server = await startServer(root)
    await load(server)
    const hmr = await connectHMR(server)
    const next = hmr.next('update')
    writeFiles(root, { 'label.ts': `export const label = 'version '` })
    server.watcher.emit('change', `${root}/label.ts`)
    const { updates } = await next
    expect(updates).toEqual([{ type: 'js-update', path: '/main.ts', acceptedPath: '/app.ts', timestamp: expect.any(Number) }])

    // app.ts is fetched again by the client: its import of label.ts now carries the timestamp.
    const t = updates[0].timestamp
    const appCode = (await get(server, `/app.ts?t=${t}`)).text
    expect(appCode).toContain(`from "/label.ts?t=${t}"`)
    expect((await get(server, `/label.ts?t=${t}`)).text).toContain(`'version '`)
    // main.ts accepted the change: it was not invalidated, it keeps its old code.
    expect(server.moduleGraph.getModuleByUrl('/main.ts')!.transformResult).not.toBeNull()
  })

  test('a change nobody accepts reloads the page', async () => {
    const root = createProject(app)
    const server = await startServer(root)
    await load(server)
    const hmr = await connectHMR(server)
    const reload = hmr.next('full-reload')
    server.watcher.emit('change', `${root}/version.ts`)
    expect(await reload).toEqual({ type: 'full-reload' })
  })

  test('CSS imported from JS accepts itself; a <link> stylesheet gets a css-update', async () => {
    const root = createProject(app)
    const server = await startServer(root)
    await load(server)
    const hmr = await connectHMR(server)
    let next = hmr.next('update')
    server.watcher.emit('change', `${root}/style.css`)
    expect((await next).updates).toEqual([
      { type: 'js-update', path: '/style.css', acceptedPath: '/style.css', timestamp: expect.any(Number) },
    ])
    next = hmr.next('update')
    server.watcher.emit('change', `${root}/base.css`)
    expect((await next).updates).toEqual([
      { type: 'css-update', path: '/base.css?direct', acceptedPath: '/base.css?direct', timestamp: expect.any(Number) },
    ])
  })

  test('an edited index.html reloads the page; a file not on the page does nothing', async () => {
    const root = createProject({ ...app, 'unused.ts': 'export {}' })
    const server = await startServer(root)
    await load(server)
    const hmr = await connectHMR(server)
    const reload = hmr.next('full-reload')
    server.watcher.emit('change', `${root}/unused.ts`)
    server.watcher.emit('change', `${root}/index.html`)
    expect(await reload).toEqual({ type: 'full-reload', path: '/index.html' })
    expect(hmr.messages.filter((m) => m.type !== 'connected')).toHaveLength(1)
  })

  test('an import removed: the module no longer imported is pruned', async () => {
    const root = createProject(app)
    const server = await startServer(root)
    await load(server)
    const hmr = await connectHMR(server)
    const prune = hmr.next('prune')
    writeFiles(root, { 'main.ts': app['main.ts'].replace(`import './style.css'\n`, '') })
    server.watcher.emit('change', `${root}/main.ts`)
    await get(server, '/main.ts') // the browser reloads and asks for it again
    expect(await prune).toEqual({ type: 'prune', paths: ['/style.css'] })
  })
})

describe('the client', () => {
  const update = (path: string, acceptedPath: string): Update => ({ type: 'js-update', path, acceptedPath, timestamp: 1 })

  test('accept(dep, cb): the callback gets the new version of the dependency', async () => {
    const imported: string[] = []
    const client = new HMRClient(async (u) => {
      imported.push(`${u.acceptedPath}?t=${u.timestamp}`)
      return { render: () => 'new' }
    })
    const hot = new HMRContext(client, '/main.ts')
    const seen: string[] = []
    hot.accept('/app.ts', (mod: any) => seen.push(mod.render()))
    await client.handleUpdates([update('/main.ts', '/app.ts')])
    expect(imported).toEqual(['/app.ts?t=1'])
    expect(seen).toEqual(['new'])
  })

  test('accept(): the module is imported again; dispose runs first, and data survives', async () => {
    const client = new HMRClient(async () => {
      // The new version runs: it creates its hot context again, and finds the data.
      const hot = new HMRContext(client, '/counter.ts')
      return { restored: hot.data.count }
    })
    const hot = new HMRContext(client, '/counter.ts')
    let next: any
    hot.accept((mod: any) => (next = mod))
    hot.dispose((data) => (data.count = 41 + 1))
    await client.handleUpdates([update('/counter.ts', '/counter.ts')])
    expect(next).toEqual({ restored: 42 })
  })

  test('the new version replaces the old version callbacks', async () => {
    const calls: string[] = []
    const client = new HMRClient(async () => ({}))
    new HMRContext(client, '/m.ts').accept('/dep.ts', () => calls.push('old'))
    new HMRContext(client, '/m.ts').accept('/dep.ts', () => calls.push('new'))
    await client.handleUpdates([update('/m.ts', '/dep.ts')])
    expect(calls).toEqual(['new'])
  })

  test('all updates are fetched before any callback runs', async () => {
    const events: string[] = []
    const client = new HMRClient(async ({ acceptedPath }) => {
      await new Promise((r) => setTimeout(r, acceptedPath === '/a.ts' ? 20 : 0))
      events.push(`fetched ${acceptedPath}`)
      return {}
    })
    const hot = new HMRContext(client, '/main.ts')
    hot.accept(['/a.ts', '/b.ts'], () => events.push('callback'))
    await client.handleUpdates([update('/main.ts', '/a.ts'), update('/main.ts', '/b.ts')])
    expect(events).toEqual(['fetched /b.ts', 'fetched /a.ts', 'callback', 'callback'])
  })

  test('prune callbacks run for modules no longer imported', async () => {
    const client = new HMRClient(async () => ({}))
    const pruned: string[] = []
    new HMRContext(client, '/style.css').prune(() => pruned.push('style'))
    await client.prune(['/style.css', '/unknown.ts'])
    expect(pruned).toEqual(['style'])
  })
})
