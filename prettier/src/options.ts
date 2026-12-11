/**
 * Prettier's options: few, on purpose. Each one is a debate it agreed to
 * have; everything else is decided for you. Defaults are Prettier 3's.
 */
import type { Doc } from './document/builders.ts'
import type { AstPath } from './common/ast-path.ts'

export interface Options {
  parser: 'babel' | 'json'
  /** The line length the printer tries to stay within. A target, not a hard limit. */
  printWidth: number
  tabWidth: number
  useTabs: boolean
  semi: boolean
  singleQuote: boolean
  /** `all`: wherever valid (also function arguments and parameters); `es5`: objects and arrays. */
  trailingComma: 'all' | 'es5' | 'none'
  /** `{ a }` rather than `{a}`. */
  bracketSpacing: boolean
  /** `(x) => x` rather than `x => x`. */
  arrowParens: 'always' | 'avoid'
}

export const defaultOptions: Options = {
  parser: 'babel',
  printWidth: 80,
  tabWidth: 2,
  useTabs: false,
  semi: true,
  singleQuote: false,
  trailingComma: 'all',
  bracketSpacing: true,
  arrowParens: 'always',
}

/** What printers receive: the options, and the original text to consult. */
export interface ParserOptions extends Options {
  originalText: string
}

/** Flags a parent passes down when it prints a child in a special position. */
export interface PrintArgs {
  /** This function is the last argument of a call, printed hugged: `foo(a, () => {`. */
  expandLastArg?: boolean
  /** This function is the first argument, hugged: `setTimeout(() => {`. */
  expandFirstArg?: boolean
}

/** Prints the current node, or the child at `selector` (a property name, or a path of them). */
export type Print = (selector?: string | (string | number)[], args?: PrintArgs) => Doc

export type Printer = (path: AstPath, options: ParserOptions, print: Print, args?: PrintArgs) => Doc

export function shouldPrintComma(options: Options, level: 'es5' | 'all' = 'es5'): boolean {
  if (options.parser === 'json') return false
  return level === 'es5' ? options.trailingComma !== 'none' : options.trailingComma === 'all'
}
