# Prettier — conceptual model

A small, readable reimplementation of the core ideas behind
[**Prettier**](https://github.com/prettier/prettier), the opinionated code
formatter, in TypeScript. It is meant to be studied, not used in production:
about 2,600 lines of code (about 3,400 with comments) that show how the real
formatter works. It covers the Doc intermediate representation and the
printer that decides where lines break, comment attachment, and printers for
JSON and a subset of JavaScript that show Prettier's best-known layouts:
hugged arguments, member chains, assignment layouts and binary chains.
Names, data structures and output follow Prettier 3, so the original's
source reads as a familiar place afterwards.

Original project: **https://github.com/prettier/prettier**

## Architecture in one picture

```
 source text ──parse──► AST (Babel-shaped, positions on every node) + a flat list of comments
                                   │
                attach comments: enclosing / preceding / following node,
                own line → leading, end of line → trailing, empty node → dangling
                                   │
                print, node by node: each printer describes the possible layouts
                                   ▼
 Doc:  group([ "foo(", indent([softline, "a,", line, "b"]), softline, ")" ])
       group = "flat if it fits, else every line in me breaks"
       conditionalGroup = "try these layouts in order"   ifBreak, fill, lineSuffix...
                                   │
                printDocToString: walk the Doc with a stack of (indentation, mode);
                at each group ask fits(): would it fit flat, up to the next line break?
                                   ▼
 formatted text:  foo(a, b)   or   foo(
                                     a,
                                     b,
                                   )
```

| Concept | Where |
| --- | --- |
| The Doc: groups, lines, indent, fill, if-break, line suffixes, conditional groups | [src/document/builders.ts](src/document/builders.ts) |
| The printer: `fits` and the break/flat modes | [src/document/printer.ts](src/document/printer.ts) |
| Propagating hard breaks to groups, `willBreak`, `removeLines` | [src/document/utils.ts](src/document/utils.ts) |
| `--debug-print-doc`: a Doc as builder calls | [src/document/debug.ts](src/document/debug.ts) |
| Tokens, comments set aside | [src/language-js/tokenizer.ts](src/language-js/tokenizer.ts) |
| Parsing a subset of JavaScript, and JSON | [src/language-js/parser.ts](src/language-js/parser.ts) |
| The path: a stack from the root to the current node | [src/common/ast-path.ts](src/common/ast-path.ts) |
| Attaching comments to nodes | [src/main/comments/attach.ts](src/main/comments/attach.ts) |
| Printing comments: leading, trailing, dangling, JSDoc | [src/main/comments/print.ts](src/main/comments/print.ts) |
| The main print: parentheses, comments and the cache around every node | [src/main/ast-to-doc.ts](src/main/ast-to-doc.ts) |
| Where parentheses are needed (or clearer) | [src/language-js/needs-parens.ts](src/language-js/needs-parens.ts) |
| The JavaScript printer: statements and expressions | [src/language-js/printer-estree.ts](src/language-js/printer-estree.ts) |
| Assignment layouts (`fluid`, `break-after-operator`...) | [src/language-js/print/assignment.ts](src/language-js/print/assignment.ts) |
| Binary and logical chains | [src/language-js/print/binaryish.ts](src/language-js/print/binaryish.ts) |
| Call arguments: hugging the first or last argument | [src/language-js/print/call-arguments.ts](src/language-js/print/call-arguments.ts) |
| Member chains: `a.b().c().d()` | [src/language-js/print/member-chain.ts](src/language-js/print/member-chain.ts) |
| Functions, arrows, parameters | [src/language-js/print/function.ts](src/language-js/print/function.ts) |
| Objects and arrays | [src/language-js/print/object.ts](src/language-js/print/object.ts) |
| Strings, numbers, template literals | [src/language-js/print/literal.ts](src/language-js/print/literal.ts) |
| `import` and `export` | [src/language-js/print/module.ts](src/language-js/print/module.ts) |
| `format()` | [src/index.ts](src/index.ts) |

## Getting started

Requires **Node.js 22.18+**, so that `.ts` files run directly. There are no
runtime dependencies and nothing to install besides the dev tools.

```bash
npm install
npm test          # the doc printer, the parser, comments, JavaScript, JSON
npm run typecheck # tsc --noEmit
npm run example   # messy code formatted, a Doc, one Doc at three widths
```

## API

```ts
import { format, printToDoc, printDocToDebug, printDocToString, builders } from './src/index.ts'

format('const user={name:"Ada",age:36}')
// 'const user = { name: "Ada", age: 36 };\n'

format('{"a":1,"b":[1,2]}', { parser: 'json' })
// '{ "a": 1, "b": [1, 2] }\n'

printDocToDebug(printToDoc('f(a, b)')) // the Doc, as builder calls

const { group, indent, line, softline, join } = builders
const doc = group(['[', indent([softline, join([',', line], ['1', '2', '3'])]), softline, ']'])
printDocToString(doc, { printWidth: 80, tabWidth: 2, useTabs: false }) // '[1, 2, 3]'
```

Options, with Prettier 3's defaults: `parser` (`'babel'` or `'json'`),
`printWidth` (80), `tabWidth` (2), `useTabs` (false), `semi` (true),
`singleQuote` (false), `trailingComma` (`'all'`), `bracketSpacing` (true),
`arrowParens` (`'always'`).

### Behaviors that match Prettier

- **The layout does not depend on the input.** The code is parsed, the
  formatting thrown away, and the tree printed from scratch. Only two
  things survive from the input on purpose: blank lines between statements
  (at most one), and an object written with a newline after `{`, which
  stays expanded.
- **Outer groups break first.** A call breaks its arguments before an
  argument breaks its contents. The printer is greedy and never backtracks:
  each group looks ahead only up to the next possible line break, so
  printing is linear in the size of the Doc.
- **Hugging.** When the last argument is a function or an object, it opens
  on the call's line and breaks inside: `app.get("/", (req, res) => {`.
  Three layouts are tried in order with a `conditionalGroup`: all flat, the
  last argument hugged, one argument per line. `setTimeout(() => {...}, 500)`
  hugs the first argument, and `useEffect(() => {...}, [deps])` always hugs.
- **Member chains are printed whole.** `a.b().c().d()` is flattened back
  into reading order and cut into groups; it goes one call per line when it
  has more than two calls and one takes a function with an expression body,
  or when it does not fit. A short or capitalized head stays on the first
  line: `this.items`, `Object.keys(x)`, `z.object(...)`.
- **Assignments pick a layout.** A chain of operators or a string goes to
  the next line after `=`; a short key never breaks after `:`; complex
  destructuring breaks on the left; everything else is *fluid*: the right
  side stays on the line if its first line fits.
- **Binary chains break at every operator or none,** the operator ending
  each line, indented according to where the chain sits (`if (`, `return (`,
  after `=`, an argument). Mixed `&&` and `||` get clarifying parentheses.
- **Parentheses are the printer's.** The parser drops them; the printer puts
  back exactly the ones each position requires, plus a few for clarity:
  `((a + b)) * c` is `(a + b) * c`, and `a && b || c` is `(a && b) || c`.
- **Comments are attached, then printed around their node.** A trailing
  `// comment` becomes a line suffix, flushed at the next newline, so it
  stays at the end of its line however the code around it breaks.
- **Strings use double quotes** unless the other kind means fewer escapes;
  numbers are lowercased and lose useless zeros; template literals are kept
  byte for byte, their expressions printed on one line.
- **JSON goes through the same printer,** with quotes kept as written and
  no trailing commas.

## What this model leaves out

This model covers only the core of Prettier. It does not include:

- the parsers: Prettier calls Babel, TypeScript, Flow, Acorn, Espree and
  others. Here a small hand-written parser reads a subset of JavaScript:
  no classes, JSX, TypeScript or Flow, getters and setters, labels,
  `yield`, or Unicode identifiers
- every language but JavaScript and JSON: CSS, Less, SCSS, Markdown, YAML,
  GraphQL, HTML, Vue, Angular, Handlebars, and embedded languages (CSS in
  styled-components, GraphQL in tags, Markdown code blocks)
- most special cases of the JavaScript printer: arrow chains, assignment
  chains, curried calls, test calls (`it("...", () => {})`), JSX, decorators,
  template-literal indentation, `quoteProps` other than `as-needed`,
  `objectWrap`, `experimentalTernaries`, and most of the dozens of
  comment handlers (this model has two)
- the CLI, configuration files and overrides, `.prettierignore`, plugins,
  caching, range formatting, cursor tracking, `--check`, `endOfLine`,
  pragmas, embedded formatting, and the width of East Asian characters
  (string length is used)

## Tests

| File | What it proves |
| --- | --- |
| [test/doc.test.ts](test/doc.test.ts) | Groups flat or broken, the outer group first, text after a group counts against it, hard lines break their parents, `ifBreak` and `indentIfBreak` by group id, `fill`, conditional groups, line suffixes, trimming, the debug printer |
| [test/parser.test.ts](test/parser.test.ts) | Comments set aside, regular expressions vs. division, nested templates, Babel-shaped nodes with positions, precedence and associativity, arrow functions found by lookahead, patterns from expressions, semicolon insertion, `for...in` heads |
| [test/comments.test.ts](test/comments.test.ts) | Attachment by position (own line, end of line, between nodes, dangling), the `else` handler, trailing line comments kept at the end of their line, JSDoc re-indented, comments at the end of blocks and files |
| [test/format.test.ts](test/format.test.ts) | The output independent of the input, blank lines, strings and numbers, parentheses, objects and arrays (expanded objects kept, numbers filled, tables broken), assignment layouts, hugged arguments, member chains, statements, ternaries, modules, templates, `semi: false`, options; every case formatted twice to check it does not change |
| [test/json.test.ts](test/json.test.ts) | Fits or breaks like JavaScript, expanded objects kept, quotes kept, no trailing commas, comments, what JSON rejects |
