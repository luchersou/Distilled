/**
 * format(): text in, text out.
 *
 *   text ──parse──► AST + comments ──attach──► AST with comments on nodes
 *        ──print──► Doc ──printDocToString──► text
 *
 * The output does not depend on how the input was laid out, except for
 * what Prettier keeps on purpose: blank lines (collapsed to one), and an
 * object written with a newline after `{`.
 */
import type { Doc } from './document/builders.ts'
import { printDocToString } from './document/printer.ts'
import { parseJs, parseJson } from './language-js/parser.ts'
import { printAstToDoc } from './main/ast-to-doc.ts'
import { attachComments } from './main/comments/attach.ts'
import { ensureAllCommentsPrinted } from './main/comments/print.ts'
import { defaultOptions, type Options, type ParserOptions } from './options.ts'

function normalize(text: string, options: Partial<Options>): { text: string; options: ParserOptions } {
  const normalized = text.replace(/^﻿/, '').replace(/\r\n?/g, '\n')
  return { text: normalized, options: { ...defaultOptions, ...options, originalText: normalized } }
}

/** The Doc for `text`: what `prettier --debug-print-doc` prints. */
export function printToDoc(text: string, options: Partial<Options> = {}): Doc {
  const { text: source, options: parserOptions } = normalize(text, options)
  const { ast, comments } = (parserOptions.parser === 'json' ? parseJson : parseJs)(source)
  attachComments(ast, comments, source)
  const doc = printAstToDoc(ast, parserOptions)
  ensureAllCommentsPrinted(comments)
  return doc
}

export function format(text: string, options: Partial<Options> = {}): string {
  const doc = printToDoc(text, options)
  return printDocToString(doc, { ...defaultOptions, ...options })
}

export { defaultOptions, type Options } from './options.ts'
export * as builders from './document/builders.ts'
export { printDocToString } from './document/printer.ts'
export { printDocToDebug } from './document/debug.ts'
export { parseJs, parseJson } from './language-js/parser.ts'
