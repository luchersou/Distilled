/**
 * The JavaScript printer: one node to one Doc.
 *
 * Each case describes the layouts a node can have, in terms of groups and
 * lines, and leaves the choice to the doc printer. The big decisions live
 * in their own files: assignments, binary chains, call arguments, member
 * chains, functions, objects and arrays, literals, modules.
 */
import {
  align,
  group,
  hardline,
  ifBreak,
  indent,
  join,
  line,
  softline,
  type Doc,
} from '../document/builders.ts'
import { printDocToString } from '../document/printer.ts'
import type { AstPath } from '../common/ast-path.ts'
import { printDanglingComments } from '../main/comments/print.ts'
import type { ParserOptions, Print, PrintArgs } from '../options.ts'
import { printAssignment } from './print/assignment.ts'
import { printBinaryish } from './print/binaryish.ts'
import { printArrowFunction, printFunction, printMethod } from './print/function.ts'
import { printNumber, printString, printTemplateLiteral } from './print/literal.ts'
import { printCallExpression, printMemberLookup } from './print/member-chain.ts'
import { printModule } from './print/module.ts'
import { printArray, printObject, printPropertyKey } from './print/object.ts'
import type { Node } from './types.ts'
import { hasComment, isBinaryish, isNextLineEmpty } from './utils.ts'

export function printEstree(path: AstPath, options: ParserOptions, print: Print, args?: PrintArgs): Doc {
  const node = path.node
  const semi = options.semi ? ';' : ''

  switch (node.type) {
    case 'JsonRoot':
      return node.node ? [print('node'), hardline] : printDanglingComments(path, true)

    case 'Program': {
      const dangling = printDanglingComments(path, true)
      const body = printStatementSequence(path, options, print, 'body')
      return dangling || body.length > 0 ? [dangling, body, hardline] : ''
    }

    // ── Statements ───────────────────────────────────────────────────────

    case 'EmptyStatement':
      return ''
    case 'ExpressionStatement': {
      const expression = print('expression')
      // Without semicolons, a line starting with ( [ ` + - / would continue the previous one.
      if (!options.semi && /^[([`+\-/]/.test(printDocToString(expression, { ...options, printWidth: Infinity }))) {
        return [';', expression]
      }
      return [expression, semi]
    }
    case 'BlockStatement':
      return printBlock(path, options, print)

    case 'VariableDeclaration': {
      const printed = path.map(() => print(), 'declarations')
      const isForHead = /^For/.test(path.parent!.type) && path.key !== 'body'
      const hasValue = node.declarations.some((declarator: Node) => declarator.init)
      return group([
        node.kind,
        ' ',
        printed[0]!,
        printed.length > 1 ? indent(printed.slice(1).map((p) => [',', hasValue && !isForHead ? hardline : line, p])) : '',
        isForHead ? '' : semi,
      ])
    }
    case 'VariableDeclarator':
      return printAssignment(path, options, print, print('id'), ' =', 'init')

    case 'IfStatement': {
      const parts: Doc[] = [group(['if (', group([indent([softline, print('test')]), softline]), ')', adjustClause(node.consequent, print('consequent'))])]
      if (node.alternate) {
        // A `// comment` after the `}` pushes `else` to the next line.
        const commentOnOwnLine = hasComment(node.consequent, (comment) => Boolean(comment.trailing) && comment.type === 'CommentLine')
        parts.push(node.consequent.type === 'BlockStatement' && !commentOnOwnLine ? ' ' : hardline)
        parts.push('else', group(adjustClause(node.alternate, print('alternate'), node.alternate.type === 'IfStatement')))
      }
      return parts
    }
    case 'ForStatement': {
      const body = adjustClause(node.body, print('body'))
      if (!node.init && !node.test && !node.update) return group(['for (;;)', body])
      return group(['for (', group([indent([softline, print('init'), ';', line, print('test'), ';', line, print('update')]), softline]), ')', body])
    }
    case 'ForInStatement':
    case 'ForOfStatement':
      return group(['for (', print('left'), node.type === 'ForOfStatement' ? ' of ' : ' in ', print('right'), ')', adjustClause(node.body, print('body'))])
    case 'WhileStatement':
      return group(['while (', group([indent([softline, print('test')]), softline]), ')', adjustClause(node.body, print('body'))])
    case 'DoWhileStatement':
      return [
        group(['do', adjustClause(node.body, print('body'))]),
        node.body.type === 'BlockStatement' ? ' ' : hardline,
        'while (',
        group([indent([softline, print('test')]), softline]),
        ')',
        semi,
      ]
    case 'ReturnStatement':
    case 'ThrowStatement':
      return [node.type === 'ReturnStatement' ? 'return' : 'throw', printReturnOrThrowArgument(path, print), semi]
    case 'BreakStatement':
    case 'ContinueStatement':
      return [node.type === 'BreakStatement' ? 'break' : 'continue', node.label ? [' ', print('label')] : '', semi]
    case 'TryStatement':
      return ['try ', print('block'), node.handler ? [' ', print('handler')] : '', node.finalizer ? [' finally ', print('finalizer')] : '']
    case 'CatchClause':
      return ['catch ', node.param ? ['(', print('param'), ') '] : '', print('body')]
    case 'SwitchStatement': {
      const cases = path.map((casePath, i) => {
        const isLast = i === node.cases.length - 1
        return [print(), !isLast && isNextLineEmpty(casePath.node, options) ? hardline : '']
      }, 'cases')
      return [
        group(['switch (', indent([softline, print('discriminant')]), softline, ')']),
        ' {',
        cases.length > 0 ? indent([hardline, join(hardline, cases)]) : '',
        hardline,
        '}',
      ]
    }
    case 'SwitchCase': {
      const consequent = node.consequent.filter((statement: Node) => statement.type !== 'EmptyStatement')
      const head: Doc = node.test ? ['case ', print('test'), ':'] : 'default:'
      if (consequent.length === 0) return head
      if (consequent.length === 1 && consequent[0].type === 'BlockStatement') return [head, ' ', print(['consequent', 0])]
      return [head, indent([hardline, printStatementSequence(path, options, print, 'consequent')])]
    }

    case 'ImportDeclaration':
    case 'ExportNamedDeclaration':
    case 'ExportDefaultDeclaration':
    case 'ExportAllDeclaration':
    case 'ImportSpecifier':
    case 'ExportSpecifier':
    case 'ImportDefaultSpecifier':
    case 'ImportNamespaceSpecifier':
      return printModule(path, options, print)

    // ── Functions ────────────────────────────────────────────────────────

    case 'FunctionDeclaration':
    case 'FunctionExpression':
      return printFunction(path, options, print, args)
    case 'ArrowFunctionExpression':
      return printArrowFunction(path, options, print, args)
    case 'ObjectMethod':
      return printMethod(path, options, print, printPropertyKey(path, options, print))

    // ── Expressions ──────────────────────────────────────────────────────

    case 'AssignmentExpression':
      return printAssignment(path, options, print, print('left'), ` ${node.operator}`, 'right')
    case 'AssignmentPattern':
      return [print('left'), ' = ', print('right')]
    case 'BinaryExpression':
    case 'LogicalExpression':
      return printBinaryish(path, options, print)
    case 'ConditionalExpression':
      return printTernary(path, print)
    case 'SequenceExpression':
      return group(join([',', line], path.map(() => print(), 'expressions')))
    case 'UnaryExpression':
      return [node.operator, /[a-z]$/.test(node.operator) ? ' ' : '', print('argument')]
    case 'UpdateExpression':
      return node.prefix ? [node.operator, print('argument')] : [print('argument'), node.operator]
    case 'AwaitExpression':
      return ['await ', print('argument')]
    case 'SpreadElement':
    case 'RestElement':
      return ['...', print('argument')]

    case 'CallExpression':
    case 'NewExpression':
      return printCallExpression(path, options, print)
    case 'MemberExpression':
      return [print('object'), printMemberLookup(path, print)]
    case 'TaggedTemplateExpression':
      return [print('tag'), print('quasi')]

    case 'ObjectExpression':
    case 'ObjectPattern':
      return printObject(path, options, print)
    case 'ObjectProperty':
      if (node.shorthand) return print('value')
      return printAssignment(path, options, print, printPropertyKey(path, options, print), ':', 'value')
    case 'ArrayExpression':
    case 'ArrayPattern':
      return printArray(path, options, print)

    case 'Identifier':
      return node.name
    case 'ThisExpression':
      return 'this'
    case 'NullLiteral':
      return 'null'
    case 'BooleanLiteral':
      return String(node.value)
    case 'NumericLiteral':
      return printNumber(node.raw)
    case 'StringLiteral':
      // JSON strings are printed as written.
      return options.parser === 'json' ? node.raw : printString(node.raw, options)
    case 'RegExpLiteral':
      return `/${node.pattern}/${[...node.flags].sort().join('')}`
    case 'TemplateLiteral':
      return printTemplateLiteral(path, options, print)
  }
  throw new Error(`Unknown node type: ${node.type}`)
}

/** Statements one per line, keeping one blank line where the input had one or more. */
function printStatementSequence(path: AstPath, options: ParserOptions, print: Print, key: string): Doc[] {
  const parts: Doc[] = []
  const statements: Node[] = path.node[key].filter((statement: Node) => statement.type !== 'EmptyStatement')
  path.each((statementPath) => {
    const statement = statementPath.node
    if (statement.type === 'EmptyStatement') return
    if (parts.length > 0) parts.push(hardline)
    parts.push(print())
    if (statement !== statements.at(-1) && isNextLineEmpty(statement, options)) parts.push(hardline)
  }, key)
  return parts
}

function printBlock(path: AstPath, options: ParserOptions, print: Print): Doc {
  const node = path.node
  const body = printStatementSequence(path, options, print, 'body')
  const dangling = printDanglingComments(path)
  if (body.length === 0 && !dangling) return '{}'
  return ['{', dangling, body.length > 0 ? indent([hardline, body]) : '', hardline, '}']
}

/** A block stays on the line (`if (a) {`); a single statement goes on the next, indented. */
function adjustClause(node: Node, clause: Doc, forceSpace = false): Doc {
  if (node.type === 'EmptyStatement') return ';'
  if (node.type === 'BlockStatement' || forceSpace) return [' ', clause]
  return indent([line, clause])
}

/** `return (\n  a &&\n  b\n);`: a returned chain that breaks gets parentheses around it. */
function printReturnOrThrowArgument(path: AstPath, print: Print): Doc {
  const node = path.node
  if (!node.argument) return ''
  if (isBinaryish(node.argument) || node.argument.type === 'SequenceExpression') {
    return group([' ', ifBreak('('), indent([softline, print('argument')]), softline, ifBreak(')')])
  }
  return [' ', print('argument')]
}

/**
 * `test ? a : b`, or, broken, each branch on its own line, its contents
 * aligned after the `? ` or `: `. A chain in the alternate is not a group of
 * its own, so the whole chain breaks together:
 *
 *   const animal = isBird
 *     ? "bird"
 *     : isCat
 *       ? "cat"
 *       : "dog";
 */
function printTernary(path: AstPath, print: Print): Doc {
  const node = path.node
  const branch = (key: string) => (node[key].type === 'ConditionalExpression' ? print(key) : align(2, print(key)))
  const parts = [print('test'), indent([line, '? ', branch('consequent'), line, ': ', branch('alternate')])]
  const isNested = path.parent!.type === 'ConditionalExpression' && path.key !== 'test'
  return isNested ? parts : group(parts)
}

