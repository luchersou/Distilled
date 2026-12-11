import { describe, expect, it } from 'vitest'
import { format } from '../src/index.ts'
import { attachComments } from '../src/main/comments/attach.ts'
import { parseJs } from '../src/language-js/parser.ts'
import { dedent, expectFormat } from './utils.ts'

/** Where each comment was attached: `value → placement NodeType`. */
function attachments(text: string): string[] {
  const { ast, comments } = parseJs(text)
  attachComments(ast, comments, text)
  const found: string[] = []
  const visit = (node: any) => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) return node.forEach(visit)
    for (const comment of node.comments ?? []) {
      const placement = comment.leading ? 'leading' : comment.trailing ? 'trailing' : 'dangling'
      found.push(`${comment.value.trim()} → ${placement} ${node.type}`)
    }
    Object.entries(node).forEach(([key, value]) => key !== 'comments' && visit(value))
  }
  visit(ast)
  return found.sort()
}

describe('attaching comments', () => {
  it('attaches by position on the line: own line → following, end of line → preceding', () => {
    expect(attachments('// about a\nconst a = 1 // about 1\nb()')).toEqual([
      'about 1 → trailing VariableDeclaration',
      'about a → leading VariableDeclaration',
    ])
  })

  it('attaches a comment between two nodes to the closer one', () => {
    expect(attachments('f(a /* after a */, /* before b */ b)')).toEqual(['after a → trailing Identifier', 'before b → leading Identifier'])
  })

  it('leaves comments in empty nodes dangling', () => {
    expect(attachments('function f() { /* empty body */ }\ng(/* no args */)\nconst o = { /* nothing */ }')).toEqual([
      'empty body → dangling BlockStatement',
      'no args → dangling CallExpression',
      'nothing → dangling ObjectExpression',
    ])
  })

  it('keeps a comment between `}` and `else` with the `if` branch', () => {
    expect(attachments('if (a) {\n  b()\n} // because\nelse {\n  c()\n}')).toEqual(['because → trailing BlockStatement'])
  })
})

describe('printing comments', () => {
  it('prints leading, trailing and dangling comments in place', () => {
    expectFormat(
      dedent`
        // Configuration


        const a = 1 // trailing
        /* block */ const b = 2
        function f(/* nothing */) {
          // only a comment
        }
        const o = { /* empty */ }
        call(/* no arguments */)
      `,
      dedent`
        // Configuration

        const a = 1; // trailing
        /* block */ const b = 2;
        function f(/* nothing */) {
          // only a comment
        }
        const o = {
          /* empty */
        };
        call(/* no arguments */);
      `,
    )
  })

  it('keeps a line comment at the end of its line, however the code breaks', () => {
    expectFormat(
      'const config = { port: 8080, // the default\n host: "localhost" }',
      dedent`
        const config = {
          port: 8080, // the default
          host: "localhost",
        };
      `,
    )
    // In a chain of operators, a line comment forces the break where it is.
    expectFormat(
      'const ok = isReady && // ready first\n isValid',
      dedent`
        const ok =
          isReady && // ready first
          isValid;
      `,
    )
  })

  it('moves `else` to its own line after a commented branch', () => {
    expectFormat(
      'if (a) {\n  b()\n} // because\nelse {\n  c()\n}',
      dedent`
        if (a) {
          b();
        } // because
        else {
          c();
        }
      `,
    )
  })

  it('re-indents JSDoc comments, keeps other block comments as written', () => {
    expectFormat(
      '    /**\n       * Adds.\n    * @param a\n         */\nfunction add(a) {}\n/* keep\n     this */\nx()',
      dedent`
        /**
         * Adds.
         * @param a
         */
        function add(a) {}
        /* keep
             this */
        x();
      `,
    )
  })

  it('keeps comments at the end of a block and of the file', () => {
    expectFormat(
      'function f() {\n  a()\n\n  // the end\n}\n// eof',
      dedent`
        function f() {
          a();

          // the end
        }
        // eof
      `,
    )
  })

  it('formats a file with only comments', () => {
    expectFormat('// just\n// comments', '// just\n// comments\n')
    expect(format('')).toBe('')
  })
})
