import { describe, expect, it } from 'vitest'
import { format } from '../src/index.ts'
import { dedent, expectFormat } from './utils.ts'

const json = { parser: 'json' } as const

describe('JSON', () => {
  it('uses the same printer as JavaScript: flat if it fits, broken if not', () => {
    expectFormat('{"name":"model","version":1,"tags":["a","b"]}', '{ "name": "model", "version": 1, "tags": ["a", "b"] }\n', json)
    expectFormat(
      '{"compilerOptions":{"target":"ES2022","strict":true,"lib":["ES2022"]},"include":["src","test"]}',
      dedent`
        {
          "compilerOptions": { "target": "ES2022", "strict": true, "lib": ["ES2022"] },
          "include": ["src", "test"]
        }
      `,
      json,
    )
  })

  it('keeps an object expanded if it was written expanded, as in JavaScript', () => {
    expectFormat('{\n"a": 1, "b": {"c": 2}}', '{\n  "a": 1,\n  "b": { "c": 2 }\n}\n', json)
  })

  it('keeps quotes and strings as written, and never adds trailing commas', () => {
    expectFormat(`{'a': 'x', "b": "\\u00e9"}`, `{ 'a': 'x', "b": "\\u00e9" }\n`, json)
    expect(format('[1, 2, 3]', { ...json, printWidth: 8 })).toBe('[\n  1, 2,\n  3\n]\n')
  })

  it('accepts comments (JSON with comments, as in tsconfig.json)', () => {
    expectFormat('// settings\n{"a": 1 // one\n}', '// settings\n{\n  "a": 1 // one\n}\n', json)
  })

  it('rejects what JSON does not allow', () => {
    expect(() => format('{"a": f()}', json)).toThrow('CallExpression is not allowed in JSON (1:7)')
    expect(() => format('{a}', json)).toThrow('ObjectProperty is not allowed in JSON')
    expect(() => format('[1,,2]', json)).toThrow('A hole is not allowed in JSON')
    expect(() => format('{"a": 1} {}', json)).toThrow('Unexpected token "{"')
  })
})
