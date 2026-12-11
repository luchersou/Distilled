import { describe, expect, it } from 'vitest'
import { parseJs } from '../src/language-js/parser.ts'
import { tokenize } from '../src/language-js/tokenizer.ts'

const expression = (text: string) => parseJs(text).ast.body[0].expression

describe('tokenizer', () => {
  it('sets comments aside, with their positions', () => {
    const { tokens, comments } = tokenize('a /* b */ + c // d')
    expect(tokens.map((t) => t.value)).toEqual(['a', '+', 'c', ''])
    expect(comments).toEqual([
      { type: 'CommentBlock', value: ' b ', start: 2, end: 9 },
      { type: 'CommentLine', value: ' d', start: 14, end: 18 },
    ])
  })

  it('tells a regular expression from a division by what comes before', () => {
    expect(tokenize('a / b / c').tokens.map((t) => t.type)).toEqual(['name', 'punct', 'name', 'punct', 'name', 'eof'])
    expect(tokenize('x = /a\\/[/]b/gi').tokens[2]).toMatchObject({ type: 'regex', value: '/a\\/[/]b/gi' })
  })

  it('splits template literals around their expressions, even nested ones', () => {
    const { tokens } = tokenize('`a${ {b: `c${d}`} }e`')
    expect(tokens.filter((t) => t.type === 'template').map((t) => t.value)).toEqual(['`a${', '`c${', '}`', '}e`'])
  })
})

describe('parser', () => {
  it('builds Babel-shaped nodes with positions', () => {
    expect(expression('a.b(1)')).toMatchObject({
      type: 'CallExpression',
      start: 0,
      end: 6,
      callee: { type: 'MemberExpression', object: { name: 'a' }, property: { name: 'b' } },
      arguments: [{ type: 'NumericLiteral', value: 1, raw: '1' }],
    })
  })

  it('applies precedence and associativity, and drops parentheses', () => {
    expect(expression('a + b * c ** d ** e')).toMatchObject({
      operator: '+',
      right: { operator: '*', right: { operator: '**', left: { name: 'c' }, right: { operator: '**' } } },
    })
    expect(expression('(a + b) * c')).toMatchObject({ operator: '*', left: { operator: '+' } })
    expect(expression('a ?? b || c')).toMatchObject({ type: 'LogicalExpression', operator: '??' })
  })

  it('reads arrow functions by looking ahead for `=>`', () => {
    expect(expression('(a, { b = 1 }, ...c) => a')).toMatchObject({
      type: 'ArrowFunctionExpression',
      params: [{ type: 'Identifier' }, { type: 'ObjectPattern', properties: [{ value: { type: 'AssignmentPattern' } }] }, { type: 'RestElement' }],
    })
    expect(expression('(a, b)')).toMatchObject({ type: 'SequenceExpression' })
    expect(expression('async x => x')).toMatchObject({ type: 'ArrowFunctionExpression', async: true })
  })

  it('turns expressions into patterns where they are assigned to', () => {
    expect(expression('[a, { b }] = c')).toMatchObject({
      type: 'AssignmentExpression',
      left: { type: 'ArrayPattern', elements: [{ type: 'Identifier' }, { type: 'ObjectPattern' }] },
    })
  })

  it('inserts semicolons at line breaks, but not inside an expression', () => {
    expect(parseJs('a = 1\nb = 2').ast.body).toHaveLength(2)
    expect(parseJs('a = b\n(c)').ast.body).toHaveLength(1) // a call: b(c)
    expect(parseJs('return\nx').ast.body[0]).toMatchObject({ type: 'ReturnStatement', argument: null })
    expect(() => parseJs('a b')).toThrow('Unexpected token "b" (1:3)')
  })

  it('reads `in` in a for-in head as the loop, not an operator', () => {
    expect(parseJs('for (const k in o) {}').ast.body[0]).toMatchObject({ type: 'ForInStatement', left: { kind: 'const' } })
  })
})
