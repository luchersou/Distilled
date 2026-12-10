/**
 * The scanner: which strings in your project might be class names.
 *
 * Tailwind does not parse HTML, JSX or anything else. It reads every
 * source file as plain text and pulls out every token that *could* be a
 * class. Most are not (`const`, `return`, `div`), and that is fine: the
 * compiler ignores what it cannot parse. This is why class names must
 * appear whole in your source: `bg-${color}-500` never contains the token
 * `bg-red-500`, so no CSS is generated for it.
 *
 * The original scanner (Oxide) is ~21k lines of Rust: a state machine per
 * language, parallel file walking, `.gitignore` handling. This keeps the
 * idea: split on characters a class cannot contain, except inside `[...]`,
 * where an arbitrary value may hold quotes, `=` or `>`.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

/** Characters that end a token, outside brackets. */
const BOUNDARY = /[\s"'`<>{};,=\\]/

export function extractCandidates(content: string): string[] {
  const found = new Set<string>()
  let token = ''
  let depth = 0
  const flush = () => {
    if (token !== '') addToken(token, found)
    token = ''
    depth = 0
  }
  for (const char of content) {
    if (depth > 0) {
      if (/\s/.test(char)) {
        flush() // arbitrary values use `_` for spaces: whitespace means it was not one
        continue
      }
      if (char === '[') depth++
      else if (char === ']') depth--
      token += char
      continue
    }
    if (BOUNDARY.test(char)) {
      flush()
      continue
    }
    if (char === '[') depth++
    token += char
  }
  flush()
  return [...found]
}

function addToken(token: string, found: Set<string>): void {
  // `clsx(p-4` and `p-4.` (end of a sentence) are tried without the junk too.
  const variants = [token, token.replace(/^[\w$.]*\(/, ''), token.replace(/[.:)]+$/, '')]
  for (const candidate of variants) {
    if (candidate.length > 0 && /[a-z@!\-\[*]/.test(candidate[0]!) && !candidate.endsWith(':')) found.add(candidate)
  }
}

// ── Files ──────────────────────────────────────────────────────────────

export interface SourceEntry {
  /** The directory the pattern is relative to: where the CSS file is. */
  base: string
  pattern: string
  negated: boolean
}

/** Never scanned: dependencies, build output, and files that cannot hold class names. */
const IGNORED_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.next'])
const IGNORED_EXTENSIONS = /\.(css|scss|less|lock|png|jpe?g|gif|svg|webp|ico|woff2?|ttf|mp4|pdf|zip)$/i

/**
 * Scans the files matched by the `@source` entries (or, with none, every
 * file under `base`) and returns every candidate in them.
 */
export function scanFiles(sources: SourceEntry[], base: string): string[] {
  const included = sources.filter((s) => !s.negated)
  const excluded = sources.filter((s) => s.negated)
  const roots = included.length > 0 ? included : [{ base, pattern: '**/*', negated: false }]
  const candidates = new Set<string>()
  for (const { base: root, pattern } of roots) {
    for (const file of walkFiles(root)) {
      const path = relative(root, file).replaceAll('\\', '/')
      if (!globToRegExp(pattern).test(path)) continue
      if (excluded.some((e) => globToRegExp(e.pattern).test(relative(e.base, file).replaceAll('\\', '/')))) continue
      for (const candidate of extractCandidates(readFileSync(file, 'utf8'))) candidates.add(candidate)
    }
  }
  return [...candidates]
}

function* walkFiles(dir: string): Generator<string> {
  for (const entry of readdirSync(dir)) {
    if (IGNORED_DIRS.has(entry)) continue
    const path = join(dir, entry)
    if (statSync(path).isDirectory()) yield* walkFiles(path)
    else if (!IGNORED_EXTENSIONS.test(entry)) yield path
  }
}

/** `**` any directories, `*` anything but `/`, `{a,b}` alternatives. A directory pattern means everything in it. */
export function globToRegExp(pattern: string): RegExp {
  pattern = pattern.replace(/^\.\//, '')
  if (!/[*{]/.test(pattern.split('/').at(-1)!) && !/\.\w+$/.test(pattern)) pattern = `${pattern.replace(/\/$/, '')}/**/*`
  let source = ''
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i]!
    if (char === '*' && pattern[i + 1] === '*') {
      source += pattern[i + 2] === '/' ? '(?:.*/)?' : '.*'
      i += pattern[i + 2] === '/' ? 2 : 1
    } else if (char === '*') source += '[^/]*'
    else if (char === '{') source += '(?:'
    else if (char === '}') source += ')'
    else if (char === ',') source += '|'
    else source += char.replace(/[.+?^$()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`^${source}$`)
}

// ── @source inline(...) ────────────────────────────────────────────────

/**
 * Brace expansion, for safelisting: `{hover:,}bg-red-{100..300..100}` is
 * `hover:bg-red-100`, `bg-red-100`, ... six classes. Ranges take an
 * optional step.
 */
export function expandBraces(pattern: string): string[] {
  const open = pattern.indexOf('{')
  if (open === -1) return [pattern]
  let depth = 0
  let close = open
  for (; close < pattern.length; close++) {
    if (pattern[close] === '{') depth++
    else if (pattern[close] === '}' && --depth === 0) break
  }
  if (close === pattern.length) throw new Error(`The pattern \`${pattern}\` is not balanced.`)
  const prefix = pattern.slice(0, open)
  const body = pattern.slice(open + 1, close)
  const suffixes = expandBraces(pattern.slice(close + 1))

  let options: string[]
  const range = /^(-?\d+)\.\.(-?\d+)(?:\.\.(-?\d+))?$/.exec(body)
  if (range) {
    const [from, to] = [Number(range[1]), Number(range[2])]
    const step = Math.abs(Number(range[3] ?? 1)) || 1
    options = []
    if (from <= to) for (let n = from; n <= to; n += step) options.push(String(n))
    else for (let n = from; n >= to; n -= step) options.push(String(n))
  } else {
    // Split on top-level commas: `{a,{b,c}}` has two options, the second nested.
    options = []
    let current = ''
    let level = 0
    for (const char of body) {
      if (char === ',' && level === 0) {
        options.push(current)
        current = ''
        continue
      }
      if (char === '{') level++
      if (char === '}') level--
      current += char
    }
    options.push(current)
    options = options.flatMap(expandBraces)
  }
  return options.flatMap((option) => suffixes.map((suffix) => prefix + option + suffix))
}
