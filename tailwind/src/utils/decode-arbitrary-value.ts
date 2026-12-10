/**
 * Turns the inside of `[...]` in a class name back into CSS.
 *
 * Class names cannot contain spaces, so arbitrary values spell them as
 * underscores: `grid-cols-[1fr_auto]` means `1fr auto`. An escaped `\_` is
 * a real underscore, and so is one inside `url()` or a `var()` name.
 *
 * People also write `calc(100%-2rem)`, which CSS rejects: `-` needs spaces
 * around it there. Inside math functions, binary operators get their
 * spaces back.
 */
const MATH_FUNCTIONS = new Set(['calc', 'min', 'max', 'clamp', 'mod', 'rem', 'round', 'pow', 'sqrt', 'hypot'])

export function decodeArbitraryValue(input: string): string {
  let out = ''
  const functions: string[] = [] // the functions we are inside of, innermost last
  for (let i = 0; i < input.length; i++) {
    const char = input[i]!
    const inside = functions.at(-1)
    if (char === '\\' && input[i + 1] === '_') {
      out += '_'
      i++
    } else if (char === '(') {
      functions.push(/[\w-]*$/.exec(out)![0])
      out += char
    } else if (char === ')') {
      functions.pop()
      out += char
    } else if (char === '_') {
      out += inside === 'url' || (inside === 'var' && !out.slice(out.lastIndexOf('(')).includes(',')) ? '_' : ' '
    } else if (inside !== undefined && MATH_FUNCTIONS.has(inside) && isBinaryOperator(out, char, input[i + 1])) {
      out = `${out.trimEnd()} ${char} `
      while (input[i + 1] === ' ' || input[i + 1] === '_') i++
    } else {
      out += char
    }
  }
  return out
}

/** `-` and `+` are binary after a value (a digit, a unit, a `%` or a `)`), not after `(`, a comma or another operator. */
function isBinaryOperator(before: string, char: string, next: string | undefined): boolean {
  if (char === '*' || char === '/') return true
  if (char !== '-' && char !== '+') return false
  const previous = before.trimEnd().at(-1)
  if (previous === undefined || '(,*/+-'.includes(previous)) return false
  if (char === '-' && next === '-') return false // the start of a custom property, as in `calc(var(--a)--b)` is not CSS anyway
  // `1e-3` is a number, not a subtraction.
  if (/\d[eE]$/.test(before)) return false
  return true
}

/**
 * Rejects values that would break out of the declaration they are put in:
 * unbalanced brackets, or a top-level `;` or `}`.
 */
export function isValidArbitrary(input: string): boolean {
  const closing: string[] = []
  for (let i = 0; i < input.length; i++) {
    const char = input[i]!
    if (char === '\\') {
      i++
    } else if (char === '"' || char === "'") {
      while (++i < input.length && input[i] !== char) if (input[i] === '\\') i++
      if (i >= input.length) return false
    } else if (char === '(' || char === '[' || char === '{') {
      closing.push(char === '(' ? ')' : char === '[' ? ']' : '}')
    } else if (char === ')' || char === ']' || char === '}') {
      if (closing.pop() !== char) return false
    } else if (char === ';' && closing.length === 0) {
      return false
    }
  }
  return closing.length === 0
}
