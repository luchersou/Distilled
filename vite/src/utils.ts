// Small helpers shared by the dev server and the build: paths and URLs,
// hashes, a string editor that keeps offsets stable, and an AST walker.

import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Node } from 'acorn'

// ─── Paths and URLs ──────────────────────────────────────────────────────────

/**
 * Every id in Vite is a POSIX-style path, even on Windows (`C:/app/src/x.ts`).
 * One spelling per file means one key per file in every map.
 */
export function normalizePath(p: string): string {
  return path.posix.normalize(p.replaceAll('\\', '/'))
}

/** Where the browser's HMR runtime lives on disk, and the URL it is served at. */
export const CLIENT_ENTRY = normalizePath(
  fileURLToPath(new URL('./client/client.ts', import.meta.url)),
)
export const CLIENT_PUBLIC_PATH = '/@vite/client'

/** Files outside the root are served as `/@fs/<absolute path>`. */
export const FS_PREFIX = '/@fs/'

export function fsPathFromUrl(url: string): string {
  const rest = url.slice(FS_PREFIX.length)
  return /^[a-zA-Z]:/.test(rest) ? rest : '/' + rest // Windows drive or POSIX root
}

export const cleanUrl = (url: string): string => url.replace(/[?#].*$/s, '')

/** `react`, `@scope/pkg/sub`: anything that is not a path or a URL. */
export const bareImportRE = /^(?![a-zA-Z]:)[\w@](?!.*:\/\/)/

const knownJsExt = /\.(?:[cm]?[jt]s|[jt]sx)$/
export function isJSRequest(url: string): boolean {
  const file = cleanUrl(url)
  if (knownJsExt.test(file)) return true
  // `/@vite/client`, `/src/main` (extensionless imports resolve to JS)
  return !path.extname(file) && !file.endsWith('/')
}

export const isCSSRequest = (url: string): boolean => /\.css(?:$|\?)/.test(url)

const importQueryRE = /(\?|&)import=?(?:&|$)/
const directRequestRE = /(\?|&)direct=?(?:&|$)/
export const isImportRequest = (url: string): boolean => importQueryRE.test(url)
/** A stylesheet asked for by a `<link>` tag: served as CSS, not as a JS module. */
export const isDirectCSSRequest = (url: string): boolean =>
  isCSSRequest(url) && directRequestRE.test(url)

/** Drop one query parameter, keeping the others. */
function removeQuery(url: string, re: RegExp): string {
  return url.replace(re, '$1').replace(/[?&]$/, '')
}
export const removeImportQuery = (url: string) => removeQuery(url, importQueryRE)
export const removeTimestampQuery = (url: string) => removeQuery(url, /(\?|&)t=\d{13}&?/)

export function injectQuery(url: string, query: string): string {
  const [file, search] = url.split('?') as [string, string | undefined]
  return `${file}?${query}${search ? `&${search}` : ''}`
}

export function getHash(content: string | Uint8Array, length = 8): string {
  return createHash('sha256').update(content).digest('hex').slice(0, length)
}

export function isFile(file: string): boolean {
  return fs.statSync(file, { throwIfNoEntry: false })?.isFile() ?? false
}

/** A name that can be used as a JS identifier: `my-button.ts` → `my_button`. */
export function makeLegalIdentifier(str: string): string {
  const id = str.replace(/\.[^.]*$/, '').replace(/[^\w$]/g, '_')
  return /^\d/.test(id) ? `_${id}` : id || '_'
}

// ─── Editing code by offset ──────────────────────────────────────────────────

/**
 * A tiny MagicString: edits refer to offsets in the *original* code, so they
 * can be recorded in any order while walking an AST, and applied at the end.
 * (The real one also produces source maps; this one does not.)
 */
export class MagicString {
  private edits: { start: number; end: number; content: string; order: number }[] = []
  private head = ''
  private tail = ''
  readonly original: string

  constructor(original: string) {
    this.original = original
  }

  overwrite(start: number, end: number, content: string): this {
    this.edits.push({ start, end, content, order: this.edits.length })
    return this
  }
  remove(start: number, end: number): this {
    return this.overwrite(start, end, '')
  }
  /** Insert before the character at `index`. */
  appendLeft(index: number, content: string): this {
    return this.overwrite(index, index, content)
  }
  prepend(content: string): this {
    this.head = content + this.head
    return this
  }
  append(content: string): this {
    this.tail += content
    return this
  }

  toString(): string {
    const edits = [...this.edits].sort(
      (a, b) => a.start - b.start || a.end - a.start - (b.end - b.start) || a.order - b.order,
    )
    let out = this.head
    let cursor = 0
    for (const edit of edits) {
      if (edit.start < cursor) continue // inside a range already replaced
      out += this.original.slice(cursor, edit.start) + edit.content
      cursor = edit.end
    }
    return out + this.original.slice(cursor) + this.tail
  }
}

// ─── Walking an ESTree AST ───────────────────────────────────────────────────

/** Any ESTree node, read loosely: the walkers below look at fields by name. */
export type AnyNode = Node & Record<string, any>

/** Depth-first, parents before children. Return `false` from `enter` to skip a subtree. */
export function walk(
  root: Node,
  enter: (node: AnyNode, parent: AnyNode | null) => void | false,
  leave?: (node: AnyNode, parent: AnyNode | null) => void,
): void {
  const visit = (node: AnyNode, parent: AnyNode | null) => {
    if (enter(node, parent) === false) return
    for (const key in node) {
      const value = node[key]
      if (Array.isArray(value)) {
        for (const child of value) if (child && typeof child.type === 'string') visit(child, node)
      } else if (value && typeof value.type === 'string' && key !== 'loc') {
        visit(value, node)
      }
    }
    leave?.(node, parent)
  }
  visit(root as AnyNode, null)
}

/** The URL the dev server serves a file at: root-relative, or through `/@fs/`. */
export function idToUrl(id: string, root: string): string {
  return id.startsWith(root + '/') ? id.slice(root.length) : FS_PREFIX + id.replace(/^\//, '')
}
