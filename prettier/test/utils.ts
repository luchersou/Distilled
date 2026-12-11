import { expect } from 'vitest'
import { format, type Options } from '../src/index.ts'

/** Formats `input` and checks the result, and that formatting the result changes nothing. */
export function expectFormat(input: string, expected: string, options: Partial<Options> = {}): void {
  const output = format(input, options)
  expect(output).toBe(expected)
  expect(format(output, options)).toBe(output)
}

/** A template literal's lines, without the indentation of the test file. */
export function dedent(strings: TemplateStringsArray): string {
  const text = String.raw(strings).replace(/^\n/, '')
  const indentation = Math.min(...text.split('\n').filter((line) => line.trim()).map((line) => line.search(/\S/)))
  return text
    .split('\n')
    .map((line) => line.slice(indentation))
    .join('\n')
    .replace(/[ \t]+$/, '')
}
