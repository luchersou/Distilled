/**
 * A recursive-descent parser for a subset of JavaScript, and for JSON.
 *
 * It stands in for Babel. The subset is what the printers need to show
 * Prettier's ideas: declarations, functions and arrows, objects, arrays,
 * calls and member chains, operators, template literals, the common
 * statements, and import/export. Classes, JSX, TypeScript, getters and
 * setters, labels and generators' `yield` are not here.
 *
 * Every node records `start` and `end` offsets: printers read the original
 * text through them (blank lines, the first newline of an object).
 * Parentheses leave no node: the printer decides on its own where they are
 * needed (language-js/needs-parens.ts), as Prettier does.
 */
import { syntaxError, tokenize, type Token } from './tokenizer.ts'
import type { Comment, Node } from './types.ts'
import { getPrecedence } from './utils.ts'

const ASSIGNMENT_OPERATORS = new Set(['=', '+=', '-=', '*=', '/=', '%=', '**=', '<<=', '>>=', '>>>=', '&=', '|=', '^=', '&&=', '||=', '??='])
const RESERVED = new Set(
  'break case catch class const continue debugger default delete do else export extends finally for function if import in instanceof new return super switch this throw try typeof var void while with'.split(' '),
)

/**
 * Turns an expression into the pattern it stands for, once an `=` or a
 * parameter list shows that it was one: `{ a, b = 1 }` was read as an
 * object, and becomes an ObjectPattern. Real parsers use the same trick
 * (a "cover grammar"), since they cannot know which one it is in advance.
 */
function toPattern(node: Node): Node {
  switch (node.type) {
    case 'ObjectExpression':
      node.type = 'ObjectPattern'
      for (const property of node.properties) {
        if (property.type === 'SpreadElement') toPattern(property)
        else property.value = toPattern(property.value)
      }
      break
    case 'ArrayExpression':
      node.type = 'ArrayPattern'
      node.elements = node.elements.map((element: Node | null) => element && toPattern(element))
      break
    case 'AssignmentExpression':
      node.type = 'AssignmentPattern'
      delete node.operator
      node.left = toPattern(node.left)
      break
    case 'SpreadElement':
      node.type = 'RestElement'
      node.argument = toPattern(node.argument)
      break
  }
  return node
}

class Parser {
  readonly tokens: Token[]
  readonly comments: Comment[]
  pos = 0
  /** In a `for (...)` head, `in` ends the expression instead of being an operator. */
  noIn = false

  readonly text: string

  constructor(text: string) {
    this.text = text
    ;({ tokens: this.tokens, comments: this.comments } = tokenize(text))
  }

  // ── Tokens ─────────────────────────────────────────────────────────────

  get tok(): Token {
    return this.tokens[this.pos]!
  }
  peek(): Token {
    return this.tokens[Math.min(this.pos + 1, this.tokens.length - 1)]!
  }
  next(): Token {
    return this.tokens[this.pos++]!
  }
  is(value: string, token = this.tok): boolean {
    return (token.type === 'punct' || token.type === 'name') && token.value === value
  }
  eat(value: string): boolean {
    if (!this.is(value)) return false
    this.pos++
    return true
  }
  expect(value: string): void {
    if (!this.eat(value)) this.unexpected()
  }
  unexpected(): never {
    const { type, value, start } = this.tok
    throw syntaxError(type === 'eof' ? 'Unexpected end of input' : `Unexpected token "${value}"`, this.text, start)
  }
  /** A node that started at `start` and ends with the last token read. */
  finish(type: string, start: number, props: Record<string, unknown>): Node {
    return { type, start, end: this.tokens[this.pos - 1]!.end, ...props }
  }
  /** `;`, or a place where JavaScript inserts one: before `}`, at the end, after a line break. */
  atStatementEnd(): boolean {
    return this.is(';') || this.is('}') || this.tok.type === 'eof' || this.tok.newlineBefore
  }
  semicolon(): void {
    if (!this.atStatementEnd()) this.unexpected()
    this.eat(';')
  }

  // ── Statements ─────────────────────────────────────────────────────────

  parseProgram(): Node {
    const body: Node[] = []
    while (this.tok.type !== 'eof') body.push(this.parseStatement())
    return { type: 'Program', start: 0, end: this.text.length, body }
  }

  parseStatement(): Node {
    const { start, value } = this.tok
    if (this.tok.type === 'punct') {
      if (value === '{') return this.parseBlock()
      if (this.eat(';')) return this.finish('EmptyStatement', start, {})
    }
    if (this.tok.type === 'name') {
      switch (value) {
        case 'let':
          if (this.peek().type !== 'name' && !this.is('[', this.peek()) && !this.is('{', this.peek())) break
        // fallthrough
        case 'const':
        case 'var': {
          const declaration = this.parseVariableDeclaration()
          this.semicolon()
          return this.finish('VariableDeclaration', start, { kind: declaration.kind, declarations: declaration.declarations })
        }
        case 'async':
          if (!this.is('function', this.peek()) || this.peek().newlineBefore) break
        // fallthrough
        case 'function':
          return this.parseFunction(start, 'FunctionDeclaration')
        case 'if': {
          this.next()
          const test = this.parseParenthesized()
          const consequent = this.parseStatement()
          const alternate = this.eat('else') ? this.parseStatement() : null
          return this.finish('IfStatement', start, { test, consequent, alternate })
        }
        case 'for':
          return this.parseFor(start)
        case 'while': {
          this.next()
          const test = this.parseParenthesized()
          return this.finish('WhileStatement', start, { test, body: this.parseStatement() })
        }
        case 'do': {
          this.next()
          const body = this.parseStatement()
          this.expect('while')
          const test = this.parseParenthesized()
          this.eat(';')
          return this.finish('DoWhileStatement', start, { body, test })
        }
        case 'return':
        case 'throw': {
          this.next()
          const hasArgument = value === 'throw' || !this.atStatementEnd()
          const argument = hasArgument ? this.parseExpression() : null
          this.semicolon()
          return this.finish(value === 'return' ? 'ReturnStatement' : 'ThrowStatement', start, { argument })
        }
        case 'break':
        case 'continue': {
          this.next()
          const label = this.tok.type === 'name' && !this.tok.newlineBefore ? this.parseIdentifier() : null
          this.semicolon()
          return this.finish(value === 'break' ? 'BreakStatement' : 'ContinueStatement', start, { label })
        }
        case 'try':
          return this.parseTry(start)
        case 'switch':
          return this.parseSwitch(start)
        case 'import':
          if (this.is('(', this.peek()) || this.is('.', this.peek())) break
          return this.parseImport(start)
        case 'export':
          return this.parseExport(start)
        case 'class':
          throw syntaxError('Classes are not part of this model', this.text, start)
      }
    }
    const expression = this.parseExpression()
    this.semicolon()
    return this.finish('ExpressionStatement', start, { expression })
  }

  parseBlock(): Node {
    const { start } = this.tok
    this.expect('{')
    const body: Node[] = []
    while (!this.eat('}')) body.push(this.parseStatement())
    return this.finish('BlockStatement', start, { body })
  }

  parseParenthesized(): Node {
    this.expect('(')
    const expression = this.parseExpression()
    this.expect(')')
    return expression
  }

  /** `const a = 1, { b } = c`, without the semicolon (a `for` head has none). */
  parseVariableDeclaration(): Node {
    const { start } = this.tok
    const kind = this.next().value
    const declarations: Node[] = []
    do {
      const declaratorStart = this.tok.start
      const id = toPattern(this.parsePrimary())
      const init = this.eat('=') ? this.parseAssign() : null
      declarations.push(this.finish('VariableDeclarator', declaratorStart, { id, init }))
    } while (this.eat(','))
    return this.finish('VariableDeclaration', start, { kind, declarations })
  }

  parseFor(start: number): Node {
    this.next()
    this.expect('(')
    let init: Node | null = null
    if (!this.is(';')) {
      this.noIn = true
      init = this.is('const') || this.is('let') || this.is('var') ? this.parseVariableDeclaration() : this.parseExpression()
      this.noIn = false
      if (this.is('of') || this.is('in')) {
        const type = this.next().value === 'of' ? 'ForOfStatement' : 'ForInStatement'
        const left = init.type === 'VariableDeclaration' ? init : toPattern(init)
        const right = this.parseExpression()
        this.expect(')')
        return this.finish(type, start, { left, right, body: this.parseStatement() })
      }
    }
    this.expect(';')
    const test = this.is(';') ? null : this.parseExpression()
    this.expect(';')
    const update = this.is(')') ? null : this.parseExpression()
    this.expect(')')
    return this.finish('ForStatement', start, { init, test, update, body: this.parseStatement() })
  }

  parseTry(start: number): Node {
    this.next()
    const block = this.parseBlock()
    let handler: Node | null = null
    if (this.is('catch')) {
      const catchStart = this.next().start
      let param: Node | null = null
      if (this.eat('(')) {
        param = toPattern(this.parsePrimary())
        this.expect(')')
      }
      handler = this.finish('CatchClause', catchStart, { param, body: this.parseBlock() })
    }
    const finalizer = this.eat('finally') ? this.parseBlock() : null
    if (!handler && !finalizer) this.unexpected()
    return this.finish('TryStatement', start, { block, handler, finalizer })
  }

  parseSwitch(start: number): Node {
    this.next()
    const discriminant = this.parseParenthesized()
    this.expect('{')
    const cases: Node[] = []
    while (!this.eat('}')) {
      const caseStart = this.tok.start
      let test: Node | null = null
      if (this.eat('case')) test = this.parseExpression()
      else this.expect('default')
      this.expect(':')
      const consequent: Node[] = []
      while (!this.is('case') && !this.is('default') && !this.is('}')) consequent.push(this.parseStatement())
      cases.push(this.finish('SwitchCase', caseStart, { test, consequent }))
    }
    return this.finish('SwitchStatement', start, { discriminant, cases })
  }

  /** `{ a, b as c }` in an import or an export. */
  parseModuleSpecifiers(type: 'ImportSpecifier' | 'ExportSpecifier'): Node[] {
    const specifiers: Node[] = []
    this.expect('{')
    while (!this.eat('}')) {
      const start = this.tok.start
      const first = this.parseModuleExportName()
      const second = this.eat('as') ? this.parseModuleExportName() : first
      specifiers.push(
        this.finish(type, start, type === 'ImportSpecifier' ? { imported: first, local: second } : { local: first, exported: second }),
      )
      if (!this.is('}')) this.expect(',')
    }
    return specifiers
  }

  parseModuleExportName(): Node {
    return this.tok.type === 'string' ? this.parsePrimary() : this.parseIdentifier()
  }

  parseSource(): Node {
    if (this.tok.type !== 'string') this.unexpected()
    return this.parsePrimary()
  }

  parseImport(start: number): Node {
    this.next()
    const specifiers: Node[] = []
    if (this.tok.type !== 'string') {
      if (this.tok.type === 'name') {
        const local = this.parseIdentifier()
        specifiers.push(this.finish('ImportDefaultSpecifier', local.start, { local }))
        this.eat(',')
      }
      if (this.is('*')) {
        const namespaceStart = this.next().start
        this.expect('as')
        specifiers.push(this.finish('ImportNamespaceSpecifier', namespaceStart, { local: this.parseIdentifier() }))
      } else if (this.is('{')) {
        specifiers.push(...this.parseModuleSpecifiers('ImportSpecifier'))
      }
      this.expect('from')
    }
    const source = this.parseSource()
    this.semicolon()
    return this.finish('ImportDeclaration', start, { specifiers, source })
  }

  parseExport(start: number): Node {
    this.next()
    if (this.eat('default')) {
      const isFunction = this.is('function') || (this.is('async') && this.is('function', this.peek()))
      const declaration = isFunction ? this.parseFunction(this.tok.start, 'FunctionDeclaration') : this.parseAssign()
      if (!isFunction) this.semicolon()
      return this.finish('ExportDefaultDeclaration', start, { declaration })
    }
    if (this.eat('*')) {
      const exported = this.eat('as') ? this.parseModuleExportName() : null
      this.expect('from')
      const source = this.parseSource()
      this.semicolon()
      return this.finish('ExportAllDeclaration', start, { exported, source })
    }
    if (this.is('{')) {
      const specifiers = this.parseModuleSpecifiers('ExportSpecifier')
      const source = this.eat('from') ? this.parseSource() : null
      this.semicolon()
      return this.finish('ExportNamedDeclaration', start, { declaration: null, specifiers, source })
    }
    const declaration = this.parseStatement()
    if (declaration.type !== 'VariableDeclaration' && declaration.type !== 'FunctionDeclaration') {
      throw syntaxError('Only declarations can be exported this way', this.text, declaration.start)
    }
    return this.finish('ExportNamedDeclaration', start, { declaration, specifiers: [], source: null })
  }

  // ── Functions ──────────────────────────────────────────────────────────

  parseFunction(start: number, type: 'FunctionDeclaration' | 'FunctionExpression'): Node {
    const isAsync = this.eat('async')
    this.expect('function')
    const generator = this.eat('*')
    const id = this.tok.type === 'name' ? this.parseIdentifier() : null
    const params = this.parseParams()
    const body = this.parseBlock()
    return this.finish(type, start, { id, params, body, async: isAsync, generator })
  }

  parseParams(): Node[] {
    this.expect('(')
    const params: Node[] = []
    while (!this.eat(')')) {
      params.push(toPattern(this.parseSpreadOr(() => this.parseAssign())))
      if (!this.is(')')) this.expect(',')
    }
    return params
  }

  /** Is an arrow function next? Looks past a parenthesized list for `=>`. */
  isArrowAhead(): boolean {
    let i = this.pos
    const after = this.tokens[i + 1]!
    if (this.is('async') && !after.newlineBefore && (after.type === 'name' || this.is('(', after))) i++
    const token = this.tokens[i]!
    if (token.type === 'name') return this.is('=>', this.tokens[i + 1])
    if (!this.is('(', token)) return false
    for (let depth = 0; i < this.tokens.length; i++) {
      const { type, value, tail } = this.tokens[i]!
      if (type === 'punct' && '([{'.includes(value)) depth++
      else if (type === 'punct' && ')]}'.includes(value)) depth--
      else if (type === 'template' && value[0] === '`' && !tail) depth++ // `...${ opens
      else if (type === 'template' && value[0] === '}' && tail) depth-- // }...` closes
      else if (type === 'eof') return false
      if (depth === 0) break
    }
    const next = this.tokens[i + 1]
    return next !== undefined && this.is('=>', next) && !next.newlineBefore
  }

  parseArrow(): Node {
    const { start } = this.tok
    const isAsync = this.is('async') && !this.is('=>', this.peek()) && this.eat('async')
    const params = this.tok.type === 'name' ? [this.parseIdentifier()] : this.parseParams()
    this.expect('=>')
    const noIn = this.noIn
    this.noIn = false
    const body = this.is('{') ? this.parseBlock() : this.parseAssign()
    this.noIn = noIn
    return this.finish('ArrowFunctionExpression', start, { params, body, async: isAsync })
  }

  // ── Expressions, from the loosest operator to the tightest ─────────────

  parseExpression(): Node {
    const { start } = this.tok
    const expression = this.parseAssign()
    if (!this.is(',')) return expression
    const expressions = [expression]
    while (this.eat(',')) expressions.push(this.parseAssign())
    return this.finish('SequenceExpression', start, { expressions })
  }

  parseAssign(): Node {
    if (this.isArrowAhead()) return this.parseArrow()
    const { start } = this.tok
    const left = this.parseConditional()
    if (this.tok.type !== 'punct' || !ASSIGNMENT_OPERATORS.has(this.tok.value)) return left
    const operator = this.next().value
    const right = this.parseAssign()
    return this.finish('AssignmentExpression', start, { operator, left: operator === '=' ? toPattern(left) : left, right })
  }

  parseConditional(): Node {
    const { start } = this.tok
    const test = this.parseBinary(0)
    if (!this.eat('?')) return test
    const noIn = this.noIn
    this.noIn = false
    const consequent = this.parseAssign()
    this.noIn = noIn
    this.expect(':')
    const alternate = this.parseAssign()
    return this.finish('ConditionalExpression', start, { test, consequent, alternate })
  }

  /** Precedence climbing: reads operators tighter than `minPrecedence`. `**` is right-associative. */
  parseBinary(minPrecedence: number): Node {
    const { start } = this.tok
    let left = this.parseUnary()
    for (;;) {
      const { type, value: operator } = this.tok
      const isOperator = type === 'punct' || (type === 'name' && (operator === 'instanceof' || (operator === 'in' && !this.noIn)))
      const precedence = isOperator ? getPrecedence(operator) : 0
      if (precedence === 0 || precedence <= minPrecedence) return left
      this.next()
      const right = this.parseBinary(operator === '**' ? precedence - 1 : precedence)
      const nodeType = operator === '&&' || operator === '||' || operator === '??' ? 'LogicalExpression' : 'BinaryExpression'
      left = this.finish(nodeType, start, { operator, left, right })
    }
  }

  parseUnary(): Node {
    const { start, type, value } = this.tok
    if ((type === 'punct' && '!-+~'.includes(value)) || (type === 'name' && ['typeof', 'void', 'delete'].includes(value))) {
      this.next()
      return this.finish('UnaryExpression', start, { operator: value, prefix: true, argument: this.parseUnary() })
    }
    if (this.is('await')) {
      this.next()
      return this.finish('AwaitExpression', start, { argument: this.parseUnary() })
    }
    if (this.is('++') || this.is('--')) {
      this.next()
      return this.finish('UpdateExpression', start, { operator: value, prefix: true, argument: this.parseUnary() })
    }
    const argument = this.parseCallOrMember()
    if ((this.is('++') || this.is('--')) && !this.tok.newlineBefore) {
      return this.finish('UpdateExpression', start, { operator: this.next().value, prefix: false, argument })
    }
    return argument
  }

  /** `a.b[c](d)?.e`...: everything that follows a primary expression. `new X(...)` takes no calls before its arguments. */
  parseCallOrMember(noCalls = false): Node {
    const { start } = this.tok
    let expression = this.is('new') ? this.parseNew() : this.parsePrimary()
    for (;;) {
      const optional = this.eat('?.')
      if (optional && this.is('(')) {
        expression = this.finish('CallExpression', start, { callee: expression, arguments: this.parseArguments(), optional })
      } else if (this.eat('[')) {
        const property = this.parseExpression()
        this.expect(']')
        expression = this.finish('MemberExpression', start, { object: expression, property, computed: true, optional })
      } else if (optional || this.eat('.')) {
        expression = this.finish('MemberExpression', start, { object: expression, property: this.parseIdentifier(), computed: false, optional })
      } else if (!noCalls && this.is('(')) {
        expression = this.finish('CallExpression', start, { callee: expression, arguments: this.parseArguments(), optional: false })
      } else if (this.tok.type === 'template' && this.tok.value[0] === '`') {
        expression = this.finish('TaggedTemplateExpression', start, { tag: expression, quasi: this.parseTemplate() })
      } else {
        return expression
      }
    }
  }

  parseNew(): Node {
    const { start } = this.next()
    const callee = this.parseCallOrMember(true)
    const args = this.is('(') ? this.parseArguments() : []
    return this.finish('NewExpression', start, { callee, arguments: args })
  }

  parseArguments(): Node[] {
    this.expect('(')
    const args: Node[] = []
    while (!this.eat(')')) {
      args.push(this.parseSpreadOr(() => this.parseAssign()))
      if (!this.is(')')) this.expect(',')
    }
    return args
  }

  parseSpreadOr(parse: () => Node): Node {
    const { start } = this.tok
    if (!this.eat('...')) return parse()
    return this.finish('SpreadElement', start, { argument: this.parseAssign() })
  }

  parseIdentifier(): Node {
    const token = this.tok
    if (token.type !== 'name') this.unexpected()
    this.next()
    return this.finish('Identifier', token.start, { name: token.value })
  }

  parsePrimary(): Node {
    const token = this.tok
    const { start, value } = token
    switch (token.type) {
      case 'num':
        this.next()
        return this.finish('NumericLiteral', start, { value: Number(value.replaceAll('_', '').replace(/n$/, '')), raw: value })
      case 'string':
        this.next()
        return this.finish('StringLiteral', start, { value: value.slice(1, -1), raw: value })
      case 'template':
        return this.parseTemplate()
      case 'regex': {
        this.next()
        const slash = value.lastIndexOf('/')
        return this.finish('RegExpLiteral', start, { pattern: value.slice(1, slash), flags: value.slice(slash + 1) })
      }
      case 'punct':
        if (value === '[') return this.parseArray()
        if (value === '{') return this.parseObject()
        if (value === '(') {
          this.next()
          const noIn = this.noIn
          this.noIn = false
          const expression = this.parseExpression()
          this.noIn = noIn
          this.expect(')')
          return expression
        }
        break
      case 'name':
        if (value === 'function' || (value === 'async' && this.is('function', this.peek()))) return this.parseFunction(start, 'FunctionExpression')
        if (value === 'this') return this.next(), this.finish('ThisExpression', start, {})
        if (value === 'null') return this.next(), this.finish('NullLiteral', start, {})
        if (value === 'true' || value === 'false') return this.next(), this.finish('BooleanLiteral', start, { value: value === 'true' })
        if (RESERVED.has(value)) break
        return this.parseIdentifier()
    }
    this.unexpected()
  }

  parseTemplate(): Node {
    const { start } = this.tok
    const quasis: Node[] = []
    const expressions: Node[] = []
    for (;;) {
      const chunk = this.next()
      if (chunk.type !== 'template') this.unexpected()
      const raw = chunk.value.slice(1, chunk.tail ? -1 : -2)
      quasis.push({ type: 'TemplateElement', start: chunk.start + 1, end: chunk.start + 1 + raw.length, value: { raw }, tail: chunk.tail })
      if (chunk.tail) break
      expressions.push(this.parseExpression())
    }
    return this.finish('TemplateLiteral', start, { quasis, expressions })
  }

  parseArray(): Node {
    const { start } = this.tok
    this.expect('[')
    const elements: (Node | null)[] = []
    while (!this.eat(']')) {
      if (this.eat(',')) {
        elements.push(null) // a hole: [a, , b]
        continue
      }
      elements.push(this.parseSpreadOr(() => this.parseAssign()))
      if (!this.is(']')) this.expect(',')
    }
    return this.finish('ArrayExpression', start, { elements })
  }

  parseObject(): Node {
    const { start } = this.tok
    this.expect('{')
    const properties: Node[] = []
    while (!this.eat('}')) {
      properties.push(this.parseSpreadOr(() => this.parseProperty()))
      if (!this.is('}')) this.expect(',')
    }
    return this.finish('ObjectExpression', start, { properties })
  }

  /** `a: 1`, `a`, `a = 1` (in a pattern), `[key]: v`, `"key": v`, `method() {}`, `async *method() {}`. */
  parseProperty(): Node {
    const { start } = this.tok
    const nextValue = this.peek().value
    const isAsync = this.is('async') && !['(', ':', ',', '}', '='].includes(nextValue) && this.eat('async')
    const generator = this.eat('*')
    let key: Node
    let computed = false
    if (this.eat('[')) {
      computed = true
      key = this.parseAssign()
      this.expect(']')
    } else {
      key = this.tok.type === 'string' || this.tok.type === 'num' ? this.parsePrimary() : this.parseIdentifier()
    }
    if (this.is('(')) {
      const params = this.parseParams()
      return this.finish('ObjectMethod', start, { key, computed, params, body: this.parseBlock(), async: isAsync, generator })
    }
    if (this.eat(':')) return this.finish('ObjectProperty', start, { key, value: this.parseAssign(), computed, shorthand: false })
    if (key.type !== 'Identifier' || computed) this.unexpected()
    let value: Node = { ...key }
    if (this.eat('=')) value = this.finish('AssignmentExpression', start, { operator: '=', left: value, right: this.parseAssign() })
    return this.finish('ObjectProperty', start, { key, value, computed: false, shorthand: true })
  }
}

export interface ParseResult {
  ast: Node
  comments: Comment[]
}

export function parseJs(text: string): ParseResult {
  const parser = new Parser(text)
  return { ast: parser.parseProgram(), comments: parser.comments }
}

/**
 * JSON is parsed as one JavaScript expression, as Prettier's `json` parser
 * does with Babel's `parseExpression`, then checked: only literals,
 * objects and arrays. The printer is the same as for JavaScript, with a few
 * `options.parser === 'json'` checks (no trailing commas, quotes kept).
 */
export function parseJson(text: string): ParseResult {
  const parser = new Parser(text)
  const node = parser.tok.type === 'eof' ? null : parser.parseAssign()
  if (parser.tok.type !== 'eof') parser.unexpected()
  const check = (node: Node): void => {
    switch (node.type) {
      case 'ObjectExpression':
        for (const property of node.properties) {
          if (property.type !== 'ObjectProperty' || property.computed || property.shorthand) fail(property)
          check(property.value)
        }
        return
      case 'ArrayExpression':
        return node.elements.forEach((element: Node | null) => (element ? check(element) : fail(null)))
      case 'UnaryExpression':
        if (node.operator !== '-' && node.operator !== '+') fail(node)
        return check(node.argument)
      case 'StringLiteral':
      case 'NumericLiteral':
      case 'BooleanLiteral':
      case 'NullLiteral':
        return
      default:
        fail(node)
    }
  }
  const fail = (node: Node | null): never => {
    throw syntaxError(`${node ? node.type : 'A hole'} is not allowed in JSON`, text, node?.start ?? 0)
  }
  if (node) check(node)
  return { ast: { type: 'JsonRoot', start: 0, end: text.length, node }, comments: parser.comments }
}
