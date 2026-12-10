import { describe, expect, it } from 'vitest'
import { toCss } from '../src/ast.ts'
import { parse } from '../src/css-parser.ts'
import { Theme } from '../src/theme.ts'
import { substituteFunctionsInValue } from '../src/css-functions.ts'

describe('css parser', () => {
  it('parses and prints rules, at-rules, declarations and nesting', () => {
    const css = '@media (width >= 40rem) { .a { color: red; &:hover { color: blue !important; } } }'
    expect(toCss(parse(css))).toBe(
      '@media (width >= 40rem) {\n  .a {\n    color: red;\n    &:hover {\n      color: blue !important;\n    }\n  }\n}\n',
    )
  })

  it('does not split on `;` or `{` inside strings and parentheses', () => {
    const [rule] = parse(`.a { content: "a;b{"; background: url(data:image/png;base64,xyz); }`)
    expect(rule).toMatchObject({
      nodes: [
        { property: 'content', value: '"a;b{"' },
        { property: 'background', value: 'url(data:image/png;base64,xyz)' },
      ],
    })
  })

  it('keeps license comments, drops the rest', () => {
    expect(toCss(parse('/*! keep */ /* drop */ .a { color: red; }'))).toBe('/*! keep */\n.a {\n  color: red;\n}\n')
  })

  it('reads statements and directives', () => {
    expect(parse('@import "x.css" layer(base); @apply p-4 flex;')).toMatchObject([
      { kind: 'at-rule', name: '@import', params: '"x.css" layer(base)' },
      { kind: 'at-rule', name: '@apply', params: 'p-4 flex' },
    ])
  })

  it('fails on unclosed blocks', () => {
    expect(() => parse('.a { color: red;')).toThrow()
  })
})

describe('theme and CSS functions', () => {
  const theme = new Theme()
  theme.add('--spacing', '0.25rem')
  theme.add('--color-red-500', 'oklch(63.7% 0.237 25.331)')
  theme.add('--text-lg', '1.125rem')
  theme.add('--text-lg--line-height', '1.75')

  it('resolves keys through namespaces, in order', () => {
    expect(theme.resolve('red-500', ['--background-color', '--color'])).toBe('var(--color-red-500)')
    expect(theme.resolve('blue-500', ['--color'])).toBeNull()
  })

  it('never resolves a nested key as a value', () => {
    expect(theme.resolve('lg--line-height', ['--text'])).toBeNull()
    expect(theme.resolveWith('lg', ['--text'], ['--line-height'])).toEqual([
      'var(--text-lg)',
      { '--line-height': 'var(--text-lg--line-height)' },
    ])
  })

  it('substitutes --spacing(), --theme() and --alpha()', () => {
    expect(substituteFunctionsInValue('--spacing(4)', theme)).toBe('calc(var(--spacing) * 4)')
    expect(substituteFunctionsInValue('--theme(--color-red-500)', theme)).toBe('var(--color-red-500)')
    expect(substituteFunctionsInValue('--theme(--color-nope, black)', theme)).toBe('black')
    expect(substituteFunctionsInValue('--alpha(var(--color-red-500) / 50%)', theme)).toBe(
      'color-mix(in oklab, var(--color-red-500) 50%, transparent)',
    )
  })
})
