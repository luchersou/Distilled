/**
 * Questions about the original text. Prettier throws away almost all of the
 * input's formatting; what it keeps (blank lines between statements, a line
 * break after `{` in an object, whether a comment had its own line) it
 * reads from the original text at node boundaries, with these helpers.
 */

/** The index of the first character that is not a space or a tab. */
export function skipSpaces(text: string, index: number, backwards = false): number {
  while (index >= 0 && index < text.length && (text[index] === ' ' || text[index] === '\t')) index += backwards ? -1 : 1
  return index
}

/** Past one newline at `index`, if there is one. */
export function skipNewline(text: string, index: number, backwards = false): number {
  if (text[index] === '\n') return index + (backwards ? -1 : 1)
  return index
}

/** Is there a newline right after `index` (or right before it, backwards), spaces aside? */
export function hasNewline(text: string, index: number, backwards = false): boolean {
  const start = skipSpaces(text, backwards ? index - 1 : index, backwards)
  return skipNewline(text, start, backwards) !== start
}

export const hasNewlineInRange = (text: string, start: number, end: number): boolean => text.slice(start, end).includes('\n')

/** Skips `/* ... *\/` and `// ...` comments and whitespace; returns the next significant character. */
export function getNextNonSpaceNonCommentCharacter(text: string, index: number): string | undefined {
  for (let previous = -1; previous !== index; ) {
    previous = index
    while (/\s/.test(text[index] ?? '')) index++
    if (text.startsWith('/*', index)) index = text.indexOf('*/', index) + 2
    else if (text.startsWith('//', index)) index = text.indexOf('\n', index) === -1 ? text.length : text.indexOf('\n', index)
  }
  return text[index]
}

/**
 * Is the line after the one `index` is on empty? Skips what may follow a
 * node on its line first (`,`, `;`, comments). This is how Prettier keeps
 * (at most one of) the blank lines you put between statements.
 */
export function isNextLineEmpty(text: string, index: number): boolean {
  for (let previous = -1; previous !== index; ) {
    previous = index
    while (/[,; \t]/.test(text[index] ?? '')) index++
    if (text.startsWith('/*', index)) {
      const end = text.indexOf('*/', index)
      if (!hasNewlineInRange(text, index, end)) index = end + 2
    }
  }
  if (text.startsWith('//', index)) while (index < text.length && text[index] !== '\n') index++
  const afterNewline = skipNewline(text, index)
  return afterNewline !== index && hasNewline(text, afterNewline)
}

/** Is the line before the one `index` is on empty? */
export function isPreviousLineEmpty(text: string, index: number): boolean {
  let i = skipSpaces(text, index - 1, true)
  i = skipNewline(text, i, true)
  i = skipSpaces(text, i, true)
  return skipNewline(text, i, true) !== i
}
