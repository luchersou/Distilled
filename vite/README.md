# Vite: a conceptual model

A small, readable reimplementation of the core ideas behind
[**Vite**](https://github.com/vitejs/vite), the frontend build tool, in
TypeScript. It is meant to be studied, not used in production. It is about
2,700 lines of code (about 3,500 with comments) and shows how the real tool
works. It covers:

- the dev server, which serves unbundled ES modules one request at a time
  through a plugin pipeline;
- the module graph it learns from import analysis;
- hot module replacement on both sides of a WebSocket;
- dependency pre-bundling, CommonJS included;
- `vite build`, with a Rollup-style bundler of its own: tree shaking, scope
  hoisting and code splitting.

The only runtime dependency is [acorn](https://github.com/acornjs/acorn), the
JavaScript parser. Names, data structures and messages follow Vite and Rollup,
so their source reads as a familiar place afterwards.

Original projects: **https://github.com/vitejs/vite** and
**https://github.com/rollup/rollup**

## Architecture in one picture

```
 DEV (vite)                                            BUILD (vite build)
 ──────────                                            ──────────────────
 browser: GET /src/main.ts                             index.html
      │                                                     │  html plugin: <script>s → imports
 transform middleware ── 304 if ETag matches               ▼
      │                                                 bundler: for every module reachable
 transformRequest(url)                                    resolveId → load → transform
   resolveId → load → transform  ◄── the SAME plugins ──►  (the same plugin container)
      │          (resolve, css, typescript, json,                │
      │           asset, define, html, user plugins)      parse (acorn) → scopes → link
      ▼                                                    imports to exports
 import analysis (dev only, last)                               │
   './app'  → '/src/app.ts?t=…'                            tree shaking: side effects +
   'react'  → '/node_modules/.vite/deps/react.js?v=…'      what they reference
   './a.css'→ '/src/a.css?import'                               │
   import.meta.hot → createHotContext('/src/main.ts')      chunks by "which entries reach me"
      │                                                         │
 module graph: importers, accepted deps ◄──┐               one scope per chunk: names made
                                           │               unique, imports/exports stripped
 file watcher ─ change ─► propagateUpdate ─┘                    │
   up through importers to HMR boundaries                  hashed files → renderChunk →
      │                                                    generateBundle (CSS, index.html)
 ws ─► { type: 'update', path, acceptedPath }                   │
       { type: 'full-reload' }                             dist/
      │
 client: dispose → import(acceptedPath?t=…) → accept callbacks

 pre-bundling: scan from index.html → bare imports → the bundler → node_modules/.vite/deps
```

| Concept | Where |
| --- | --- |
| Paths, URLs and their queries (`?import`, `?direct`, `?t=`), MagicString, the AST walker | [src/utils.ts](src/utils.ts) |
| The plugin interface: Rollup's hooks plus Vite's own | [src/plugin.ts](src/plugin.ts) |
| The plugin container: first wins, chained, in parallel | [src/pluginContainer.ts](src/pluginContainer.ts) |
| Config: `vite.config.ts`, the `config` hook, `.env`, `import.meta.env` | [src/config.ts](src/config.ts) |
| The order of the plugins, and why | [src/plugins/index.ts](src/plugins/index.ts) |
| Resolving: root URLs, `/@fs/`, extensions, `node_modules` and `exports` | [src/plugins/resolve.ts](src/plugins/resolve.ts) |
| TypeScript: types stripped file by file, never checked | [src/plugins/typescript.ts](src/plugins/typescript.ts) |
| CSS: a `<style>` that hot-updates itself in dev, one file in the build | [src/plugins/css.ts](src/plugins/css.ts) |
| JSON with named exports; assets as URLs, hashed in the build | [src/plugins/json.ts](src/plugins/json.ts), [src/plugins/asset.ts](src/plugins/asset.ts) |
| `define` and `import.meta.env` | [src/plugins/define.ts](src/plugins/define.ts) |
| index.html: the client added in dev, the entry in the build | [src/plugins/html.ts](src/plugins/html.ts) |
| Import analysis: rewritten imports, the graph, `import.meta.hot` | [src/plugins/importAnalysis.ts](src/plugins/importAnalysis.ts) |
| The module graph: url, id, file; importers; invalidation | [src/server/moduleGraph.ts](src/server/moduleGraph.ts) |
| One request, one module: resolve, load, transform, cache | [src/server/transformRequest.ts](src/server/transformRequest.ts) |
| The middlewares: transform with ETags, static files, index.html | [src/server/middlewares.ts](src/server/middlewares.ts) |
| The HMR WebSocket, by hand | [src/server/ws.ts](src/server/ws.ts) |
| HMR on the server: boundaries, dead ends, the update message | [src/server/hmr.ts](src/server/hmr.ts) |
| `createServer`: the container, the graph, the watcher | [src/server/index.ts](src/server/index.ts) |
| HMR in the browser: `import.meta.hot`, dispose, accept, prune | [src/client/hmr.ts](src/client/hmr.ts) |
| `/@vite/client`: the socket, updates, `<style>` and `<link>` tags | [src/client/client.ts](src/client/client.ts) |
| Pre-bundling: the cache, `?v=`, deps discovered late | [src/optimizer/index.ts](src/optimizer/index.ts) |
| The scan for bare imports | [src/optimizer/scan.ts](src/optimizer/scan.ts) |
| Scope analysis: what each identifier means | [src/rollup/scope.ts](src/rollup/scope.ts) |
| Modules: statements, imports, exports, side effects, variables, CommonJS | [src/rollup/module.ts](src/rollup/module.ts) |
| The graph: loading, execution order, tree shaking | [src/rollup/graph.ts](src/rollup/graph.ts) |
| Chunks: splitting, deconflicting, rendering | [src/rollup/chunk.ts](src/rollup/chunk.ts) |
| `rollup()` and `generate()`: hashes, renderChunk, generateBundle | [src/rollup/index.ts](src/rollup/index.ts) |
| `vite build` | [src/build.ts](src/build.ts) |
| The public API and the command line | [src/index.ts](src/index.ts), [src/cli.ts](src/cli.ts) |

## Getting started

Requires **Node.js 22.18+**, which runs `.ts` files directly and has
`module.stripTypeScriptTypes`. The model uses that function for TypeScript
where the original uses esbuild or Oxc. The model's own tests run on the real
Vitest.

```bash
npm install
npm test          # the bundler, the dev server, HMR, the build
npm run typecheck # tsc --noEmit
npm run example   # a tour on examples/app: what the browser gets, the graph, HMR messages, the build
node examples/basic.ts --serve   # then open http://localhost:5173 and edit examples/app/src/counter.ts
```

## API

```ts
import { build, createServer, defineConfig } from './src/index.ts'

const server = await createServer({ root: 'my-app' })
await server.listen() // http://localhost:5173/

const output = await build({ root: 'my-app' }) // writes my-app/dist, returns the bundle
```

```bash
node src/cli.ts [root]         # dev server
node src/cli.ts build [root]   # build
```

Config, inline or in `vite.config.ts` (an object or a function of `{ command, mode }`):
`root`, `base`, `mode`, `plugins`, `define`, `resolve.alias`, `resolve.extensions`,
`server.port`, `server.host`, `server.watch`, `build.outDir`, `build.assetsDir`,
`build.input`, `build.external`, `optimizeDeps.include`, `optimizeDeps.disabled`,
`logLevel`.

A plugin is a Rollup plugin with a few extra hooks:

```ts
const banner = (): Plugin => ({
  name: 'banner',
  enforce: 'post',                       // or 'pre'; default: after Vite's own
  apply: 'build',                        // or 'serve'; default: both
  transform(code, id) {},                // both commands
  renderChunk: (code) => `/* hi */\n${code}`,
  configureServer(server) {},            // dev only
  handleHotUpdate({ file, modules }) {}, // dev only
})
```

The bundler stands on its own, too:

```ts
import { rollup } from './src/rollup/index.ts'

const bundle = await rollup({ input: { main: '/abs/src/main.js' }, plugins: [resolve] })
const output = await bundle.generate() // or bundle.write('dist')
```

### Behaviors that match Vite

- **No bundling in dev.** The browser asks for each module and gets it after
  one pass through the plugins. Starting the server reads nothing but
  index.html and the scan, and an edit costs one file. Results are cached on
  the module graph and answered with `304` while their ETag holds.
- **Imports are rewritten to URLs.** Relative imports become root URLs, files
  outside the root go through `/@fs/`, and bare imports point at pre-bundled
  deps with `?v=<hash>` (cached for good). Anything that is not JS gets
  `?import`, so CSS, JSON and images arrive as JS modules.
- **Types are stripped, never checked.** TypeScript becomes JavaScript one file
  at a time. In dev, positions don't move, so no source map is needed.
- **The graph is learned, not computed.** Import analysis records each
  module's imports, which of them its `import.meta.hot.accept(...)` accepts,
  and whether it accepts itself. A module the browser never asked for is
  "not analyzed", and HMR does not count on it.
- **HMR walks up to boundaries.** From the changed file, through importers, to
  modules that accept it. If every path ends at a boundary, the browser
  imports `acceptedPath?t=<timestamp>` and the boundary's callback receives
  the new module. If one path reaches a module nobody imports, the page
  reloads. Modules between the change and the boundary are invalidated, so
  their next version imports the new URLs.
- **CSS accepts itself.** Imported CSS is a module that sets the text of a
  `<style>` tag and accepts its own updates. When nothing imports it anymore,
  it is pruned. A `<link>` stylesheet gets a `css-update` that swaps the tag's
  URL.
- **Dependencies are pre-bundled.** A scan from index.html finds bare imports.
  Each one becomes a single ES module, and shared code goes into common
  chunks. CommonJS is wrapped, and named imports of it are rewritten into
  property reads (`interopNamedImports`). The cache is reused until the
  lockfile changes. A dep found late triggers a new bundle and a page reload.
- **The build runs the same plugins** through the bundler, starting from
  index.html. The output is hashed files under `assets/`, one CSS file in
  load order, and index.html pointing at them.
- **Tree shaking follows Rollup.** Statements with side effects are always
  kept, along with everything they reference. Calls, assignments and property
  reads count as side effects; `/*#__PURE__*/` calls do not. A package with
  `"sideEffects": false` is dropped unless something of it is used.
- **Scope hoisting.** A chunk's modules share one scope. Names are made
  unique first come, first served in execution order (`count`, `count$1`).
  A new name never collides with an inner scope that would capture it.
- **Code splitting by entry set.** A module goes to the chunk of the exact set
  of entries that reach it. Each `import()` target is an entry. A module that
  the importing code already loaded does not count for the dynamic chunk.

## What this model leaves out

This model covers only the core of Vite and Rollup. It does not include:

- the environment API, SSR, the module runner, workers, `import.meta.glob`,
  WASM, library mode, multiple-page builds beyond several HTML inputs, the
  manifest, `modulePreload`, `public/`, a proxy, HTTPS, CORS, the error
  overlay, `hot.invalidate`, `hot.on` and custom events, `server.fs` checks,
  and restarting when the config changes;
- source maps, minification (the output stays readable, like Rollup's), and
  CSS beyond plain files: no PostCSS, preprocessors, CSS modules, `@import`
  inlining, `url()` rewriting, or per-chunk CSS (`cssCodeSplit: false`);
- JSX, enums and namespaces: the type stripper only removes erasable syntax;
- in the bundler, Rollup's finer analysis: tree shaking is per statement, not
  per declarator or property. There are no live bindings in namespace objects,
  no `output.format` other than ES, no facade chunks, and chunk hashes don't
  include the hashes of their imports. Re-exporting from CommonJS, `require()`
  of an ES module, and dynamic `require` aren't supported;
- Vite 8 now bundles with Rolldown and transforms with Oxc, both in Rust. They
  keep Rollup's plugin interface and design, which is what this model follows.

## Tests

| File | What it proves |
| --- | --- |
| [test/bundler.test.ts](test/bundler.test.ts) | Tree shaking: references, side effects, `/*#__PURE__*/`, `"sideEffects": false`. Scope hoisting: renaming first come first served, no capture by inner scopes, shorthand properties. Every export form, `export *`, `export * as`, namespaces, a missing export's error, execution order, cycles, externals. Code splitting: dynamic chunks loaded on demand, shared chunks running once, content hashes. CommonJS: wrapping, `require` chains, `__esModule`, a CommonJS entry. The output is run in Node each time. |
| [test/dev.test.ts](test/dev.test.ts) | The client in index.html; a TS module with its imports rewritten; JSON, assets and CSS through `?import`; files as they are without it; `/@fs/`; `/@vite/client`; ETags and the transform cache; `import.meta.env` and `define`; resolve and parse errors. The module graph's edges, accepted deps and self-acceptance. Pre-bundling: the scan, CommonJS interop, the bundled files run in Node, immutable caching, the cache across restarts and the lockfile, a dep found late. Config: `vite.config.ts`, plugin order, the `config` hook, `apply`. |
| [test/hmr.test.ts](test/hmr.test.ts) | `propagateUpdate`: self-accepting modules, accepting importers, dead ends, cycles, modules not analyzed. Over the WebSocket: an update and the `?t=` URLs up to the boundary, a full reload, CSS imported and linked, index.html, a pruned import. The client: accept callbacks, self-accept with dispose and `data`, new versions replacing old callbacks, all fetches before any callback, prune. |
| [test/build.test.ts](test/build.test.ts) | The files in dist/, index.html rewritten, CSS in load order, the JS tree-shaken and run, the dynamic chunk, hashes changing only where content changed, `base`, `define`, `outDir`, `external`, a `vite.config.ts` plugin, `mergeConfig`, `loadEnv`. |
