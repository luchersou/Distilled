/**
 * `CSS.escape`, as the CSSOM spec defines it. A class name like
 * `hover:bg-red-500/50` must become the selector `.hover\:bg-red-500\/50`.
 * Tailwind ships its own copy because it runs where `CSS` does not exist.
 */
export function escape(value: string): string {
  let result = ''
  const first = value.charCodeAt(0)
  if (value.length === 1 && first === 0x2d) return `\\${value}` // a lone "-"
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code === 0) {
      result += '�'
    } else if (
      (code >= 0x1 && code <= 0x1f) ||
      code === 0x7f ||
      (i === 0 && code >= 0x30 && code <= 0x39) || // a leading digit
      (i === 1 && code >= 0x30 && code <= 0x39 && first === 0x2d) // a digit after a leading "-"
    ) {
      result += `\\${code.toString(16)} `
    } else if (
      code >= 0x80 ||
      code === 0x2d || // -
      code === 0x5f || // _
      (code >= 0x30 && code <= 0x39) ||
      (code >= 0x41 && code <= 0x5a) ||
      (code >= 0x61 && code <= 0x7a)
    ) {
      result += value[i]
    } else {
      result += `\\${value[i]}`
    }
  }
  return result
}
