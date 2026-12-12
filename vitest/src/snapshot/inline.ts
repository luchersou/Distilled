/**
 * Inline snapshots: the test file rewrites itself.
 *
 *   expect(cart.items).toMatchInlineSnapshot()
 *
 * becomes, after one run,
 *
 *   expect(cart.items).toMatchInlineSnapshot(`
 *     [
 *       "apple",
 *     ]
 *   `)
 *
 * The matcher learns where it was called from the stack of an Error: file,
 * line and column. After the file has run, each recorded position is turned
 * into an offset in the source, the call's arguments are found by scanning
 * to the matching parenthesis, and the template literal replaces them,
 * indented one level deeper than the line of the call.
 */
import { fileURLToPath } from 'node:url'

export interface InlineSnapshot {
  snapshot: string
  file: string
  line: number
  column: number
}

/** The first stack frame in `file`: where the user's code called the matcher. */
export function findCallSite(stack: string, file: string): { line: number; column: number } | undefined {
  const normalize = (p: string) => p.replace(/\\/g, '/').toLowerCase()
  for (const frame of stack.split('\n').slice(1)) {
    const match = frame.match(/\(?((?:file:\/\/)?[^()\s]+):(\d+):(\d+)\)?$/)
    if (!match) continue
    const path = match[1]!.startsWith('file://') ? fileURLToPath(match[1]!) : match[1]!
    if (normalize(path) === normalize(file)) return { line: Number(match[2]), column: Number(match[3]) }
  }
  return undefined
}

/** Removes the indentation the writer added, so the stored text can be compared. */
export function stripSnapshotIndentation(inline: string): string {
  const lines = inline.split('\n')
  if (lines.length <= 2 || lines[0]!.trim() !== '' || lines.at(-1)!.trim() !== '') return inline
  const indentation = lines[1]!.match(/^[ \t]*/)![0]
  return lines
    .slice(1, -1)
    .map((line) => (line.startsWith(indentation) ? line.slice(indentation.length) : line))
    .join('\n')
}

const escape = (text: string) => text.replace(/\\/g, '\\\\').replace(/`/g, '\\`').replace(/\$\{/g, '\\${')

/** The template literal to write, indented relative to the line it goes in. */
export function prepareSnapString(snapshot: string, indent: string): string {
  const lines = escape(snapshot.trim()).split('\n')
  if (lines.length === 1) return `\`${lines[0]}\``
  const inner = indent + (indent.includes('\t') ? '\t' : '  ')
  return `\`\n${lines.map((line) => (line ? inner + line : '')).join('\n')}\n${indent}\``
}

/** Offset of the closing parenthesis of a call whose `(` is at `open`, skipping strings and templates. */
function findCallEnd(code: string, open: number): number {
  let depth = 0
  for (let i = open; i < code.length; i++) {
    const ch = code[i]!
    if (ch === '"' || ch === "'" || ch === '`') {
      for (i++; i < code.length && code[i] !== ch; i++) if (code[i] === '\\') i++
    } else if (ch === '(') depth++
    else if (ch === ')' && --depth === 0) return i
  }
  return -1
}

export function saveInlineSnapshots(code: string, snapshots: InlineSnapshot[]): string {
  const lines = code.split('\n')
  const offsetOf = (line: number, column: number) => lines.slice(0, line - 1).reduce((n, l) => n + l.length + 1, 0) + column - 1
  // From the end of the file backwards, so earlier offsets stay valid.
  const sorted = [...snapshots].sort((a, b) => b.line - a.line || b.column - a.column)
  for (const snap of sorted) {
    const index = offsetOf(snap.line, snap.column)
    const match = /toMatchInlineSnapshot\s*\(/.exec(code.slice(index))
    if (!match) continue
    const open = index + match.index + match[0].length - 1
    const close = findCallEnd(code, open)
    if (close === -1) continue
    const indent = lines[snap.line - 1]!.match(/^\s*/)![0]
    code = code.slice(0, open + 1) + prepareSnapString(snap.snapshot, indent) + code.slice(close)
  }
  return code
}
