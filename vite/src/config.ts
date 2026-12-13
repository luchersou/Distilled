// Configuration: the inline config merged over `vite.config.ts`, each
// plugin's `config` hook, `.env` files, and the final plugin list, Vite's own
// plugins and the user's in the order that makes them work together.

import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Plugin } from './plugin.ts'
import { resolvePlugins } from './plugins/index.ts'
import { normalizePath } from './utils.ts'

export interface UserConfig {
  root?: string
  /** Public path the built files are served from. */
  base?: string
  mode?: string
  plugins?: (Plugin | Plugin[] | false | null | undefined)[]
  /** Textual replacements in JS: `{ __APP_VERSION__: '"1.0"' }`. */
  define?: Record<string, string>
  resolve?: { alias?: Record<string, string>; extensions?: string[] }
  server?: { port?: number; host?: string; watch?: boolean }
  build?: { outDir?: string; assetsDir?: string; input?: string | Record<string, string>; external?: string[] }
  optimizeDeps?: { include?: string[]; disabled?: boolean }
  logLevel?: 'info' | 'silent'
  /** Read `vite.config.ts` from the root (default `true`). */
  configFile?: boolean
}

export interface ResolvedConfig {
  root: string
  base: string
  command: 'serve' | 'build'
  mode: string
  isProduction: boolean
  plugins: readonly Plugin[]
  define: Record<string, string>
  /** What `import.meta.env` holds: MODE, DEV, PROD, BASE_URL and the VITE_* variables. */
  env: Record<string, string | boolean>
  resolve: { alias: Record<string, string>; extensions: string[] }
  server: { port: number; host: string; watch: boolean }
  build: { outDir: string; assetsDir: string; input: string | Record<string, string>; external: string[] }
  optimizeDeps: { include: string[]; disabled: boolean }
  /** `node_modules/.vite`: where pre-bundled dependencies are kept. */
  cacheDir: string
  logger: { info(message: string): void }
}

export function defineConfig(config: UserConfig): UserConfig {
  return config
}

/** Deep merge: objects merge, arrays concatenate, the override wins otherwise. */
export function mergeConfig<T extends Record<string, any>>(base: T, override: T): T {
  const merged: Record<string, any> = { ...base }
  for (const [key, value] of Object.entries(override)) {
    if (value === undefined) continue
    const existing = merged[key]
    if (Array.isArray(existing) && Array.isArray(value)) merged[key] = [...existing, ...value]
    else if (isObject(existing) && isObject(value)) merged[key] = mergeConfig(existing, value)
    else merged[key] = value
  }
  return merged as T
}
const isObject = (v: unknown): v is Record<string, any> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

/** `vite.config.ts` is imported as is: Node runs TypeScript by stripping its types. */
async function loadConfigFromFile(root: string, env: { command: string; mode: string }): Promise<UserConfig> {
  for (const name of ['vite.config.ts', 'vite.config.js', 'vite.config.mjs']) {
    const file = path.join(root, name)
    if (!fs.existsSync(file)) continue
    // The query makes Node read the file again after it changed.
    const { default: config } = await import(`${pathToFileURL(file).href}?t=${Date.now()}`)
    return typeof config === 'function' ? await config(env) : config
  }
  return {}
}

/** `.env`, `.env.local`, `.env.[mode]`, `.env.[mode].local`; only VITE_* reach client code. */
export function loadEnv(mode: string, root: string): Record<string, string> {
  const env: Record<string, string> = {}
  for (const name of ['.env', '.env.local', `.env.${mode}`, `.env.${mode}.local`]) {
    const file = path.join(root, name)
    if (!fs.existsSync(file)) continue
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      const match = /^\s*([\w.-]+)\s*=\s*(.*?)\s*$/.exec(line)
      if (match && match[1]!.startsWith('VITE_')) env[match[1]!] = match[2]!.replace(/^(['"])(.*)\1$/, '$2')
    }
  }
  return env
}

export async function resolveConfig(
  inlineConfig: UserConfig,
  command: 'serve' | 'build',
): Promise<ResolvedConfig> {
  const root = normalizePath(path.resolve(inlineConfig.root ?? process.cwd()))
  const defaultMode = command === 'build' ? 'production' : 'development'
  const envForFile = { command, mode: inlineConfig.mode ?? defaultMode }
  const fileConfig = inlineConfig.configFile === false ? {} : await loadConfigFromFile(root, envForFile)
  let config = mergeConfig(fileConfig, inlineConfig)

  const userPlugins = (config.plugins ?? [])
    .flat()
    .filter((p): p is Plugin => !!p && (!p.apply || p.apply === command))
  for (const plugin of userPlugins) {
    const partial = plugin.config?.(config, envForFile)
    if (partial) config = mergeConfig(config, partial)
  }

  const mode = config.mode ?? defaultMode
  const isProduction = mode === 'production'
  const base = config.base ?? '/'
  const logLevel = config.logLevel ?? 'info'
  const resolved: ResolvedConfig = {
    root,
    base,
    command,
    mode,
    isProduction,
    plugins: [],
    define: config.define ?? {},
    env: { ...loadEnv(mode, root), MODE: mode, DEV: !isProduction, PROD: isProduction, BASE_URL: base },
    resolve: {
      alias: config.resolve?.alias ?? {},
      extensions: config.resolve?.extensions ?? ['.mjs', '.js', '.mts', '.ts', '.jsx', '.tsx', '.json'],
    },
    server: { port: 5173, host: 'localhost', watch: true, ...config.server },
    build: {
      outDir: normalizePath(path.resolve(root, config.build?.outDir ?? 'dist')),
      assetsDir: config.build?.assetsDir ?? 'assets',
      input: config.build?.input ?? normalizePath(path.join(root, 'index.html')),
      external: config.build?.external ?? [],
    },
    optimizeDeps: { include: [], disabled: false, ...config.optimizeDeps },
    cacheDir: normalizePath(path.join(root, 'node_modules/.vite')),
    logger: { info: (message) => logLevel !== 'silent' && console.log(message) },
  }

  const byEnforce = (enforce?: 'pre' | 'post') => userPlugins.filter((p) => p.enforce === enforce)
  resolved.plugins = resolvePlugins(resolved, byEnforce('pre'), byEnforce(), byEnforce('post'))
  for (const plugin of resolved.plugins) plugin.configResolved?.(resolved)
  return resolved
}
