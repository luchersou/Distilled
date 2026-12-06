/**
 * Issues, `ZodError`, and the functions that format errors for display.
 *
 * An issue is plain data: a `code`, the `path` to the bad value, and the
 * details for that code (`minimum`, `expected`...). Parsers push *raw* issues
 * without a message. The message is filled in only at the end, by
 * `finalizeIssue`, which asks a chain of error maps from the most specific
 * (the check or schema that raised it) to the least (the locale). That is how
 * one rule can have a custom message per schema, per parse call, per app, or
 * per language without any parser knowing about it.
 */
import type { ParseContext, ZodConfig } from './core.ts'
import { jsonStringifyReplacer, type Primitive } from './util.ts'

interface IssueBase {
  path: PropertyKey[]
  message: string
  /** Only kept when the parse is called with `reportInput: true`. */
  input?: unknown
}

export interface InvalidTypeIssue extends IssueBase {
  code: 'invalid_type'
  expected: string
}

export interface TooSmallIssue extends IssueBase {
  code: 'too_small'
  /** What was measured: `'number'`, `'string'` (length), `'array'` (length)... */
  origin: string
  minimum: number | bigint
  inclusive?: boolean
  exact?: boolean
}

export interface TooBigIssue extends IssueBase {
  code: 'too_big'
  origin: string
  maximum: number | bigint
  inclusive?: boolean
  exact?: boolean
}

export interface InvalidFormatIssue extends IssueBase {
  code: 'invalid_format'
  /** `'email'`, `'url'`, `'uuid'`, `'regex'`, `'starts_with'`... */
  format: string
  pattern?: string
  prefix?: string
  suffix?: string
  includes?: string
}

export interface NotMultipleOfIssue extends IssueBase {
  code: 'not_multiple_of'
  divisor: number
}

export interface UnrecognizedKeysIssue extends IssueBase {
  code: 'unrecognized_keys'
  keys: string[]
}

export interface InvalidUnionIssue extends IssueBase {
  code: 'invalid_union'
  /** The issues of each option that was tried. */
  errors: Issue[][]
  note?: string
  discriminator?: PropertyKey
}

export interface InvalidKeyIssue extends IssueBase {
  code: 'invalid_key'
  origin: 'record'
  issues: Issue[]
}

export interface InvalidValueIssue extends IssueBase {
  code: 'invalid_value'
  values: Primitive[]
}

export interface CustomIssue extends IssueBase {
  code: 'custom'
  params?: Record<string, unknown> | undefined
}

export type Issue =
  | InvalidTypeIssue
  | TooSmallIssue
  | TooBigIssue
  | InvalidFormatIssue
  | NotMultipleOfIssue
  | UnrecognizedKeysIssue
  | InvalidUnionIssue
  | InvalidKeyIssue
  | InvalidValueIssue
  | CustomIssue

/** Anything that can raise an issue: a schema or a check. Its `def.error` is consulted for the message. */
export interface IssueOwner {
  _zod: { def: { error?: ErrorMap | undefined } }
}

type RawOf<T> = T extends Issue
  ? Omit<T, 'path' | 'message'> & {
      path?: PropertyKey[]
      message?: string | undefined
      /** The schema or check that raised the issue. */
      inst?: IssueOwner | undefined
      /** The schema whose check raised the issue. Its error map is the fallback for its checks. */
      schema?: IssueOwner | undefined
      /** `true` lets the remaining checks run after this issue. */
      continue?: boolean | undefined
    }
  : never

/** An issue as parsers create it: no message yet, and a few internal fields. */
export type RawIssue = RawOf<Issue>

/**
 * Produces the message for an issue. Return `undefined` to let the next map in
 * the chain decide.
 */
export type ErrorMap = (issue: RawIssue) => { message: string } | string | undefined | null

function unwrapMessage(result: ReturnType<ErrorMap> | undefined): string | undefined {
  return typeof result === 'string' ? result : (result?.message ?? undefined)
}

/** Gives a raw issue its message and removes the internal fields. */
export function finalizeIssue(issue: RawIssue, ctx: ParseContext | undefined, config: ZodConfig): Issue {
  const message =
    issue.message ??
    unwrapMessage(issue.inst?._zod.def.error?.(issue)) ??
    unwrapMessage(issue.schema !== issue.inst ? issue.schema?._zod.def.error?.(issue) : undefined) ??
    unwrapMessage(ctx?.error?.(issue)) ??
    unwrapMessage(config.customError?.(issue)) ??
    unwrapMessage(config.localeError?.(issue)) ??
    'Invalid input'

  const { inst: _inst, schema: _schema, continue: _continue, input, ...rest } = issue
  const final = { ...rest, path: issue.path ?? [], message } as Issue
  if (ctx?.reportInput) final.input = input
  return final
}

/**
 * Thrown by `parse()`. `T` is the schema's output type, so formatting helpers
 * can type the field names (`flattenError(error).fieldErrors.email`).
 */
export class ZodError<T = unknown> extends Error {
  declare readonly _output: T
  readonly issues: Issue[]

  constructor(issues: Issue[]) {
    super(JSON.stringify(issues, jsonStringifyReplacer, 2))
    this.name = 'ZodError'
    this.issues = issues
  }
}

// ── Formatting ────────────────────────────────────────────────────────────

export interface FlattenedError<T> {
  /** Issues about the value itself (empty path). */
  formErrors: string[]
  /** Messages grouped by the first key of the path: the shape of a flat form. */
  fieldErrors: { [K in keyof T]?: string[] }
}

export function flattenError<T>(error: ZodError<T>): FlattenedError<T> {
  const formErrors: string[] = []
  const fieldErrors: Record<PropertyKey, string[]> = {}
  for (const issue of error.issues) {
    const key = issue.path[0]
    if (key === undefined) formErrors.push(issue.message)
    else (fieldErrors[key] ??= []).push(issue.message)
  }
  return { formErrors, fieldErrors: fieldErrors as FlattenedError<T>['fieldErrors'] }
}

/** Messages arranged in the shape of the data, for nested forms. */
export interface ErrorTree {
  errors: string[]
  properties?: Record<string, ErrorTree>
  items?: ErrorTree[]
}

export function treeifyError(error: ZodError): ErrorTree {
  const root: ErrorTree = { errors: [] }
  const add = (issues: Issue[], basePath: PropertyKey[]) => {
    for (const issue of issues) {
      const path = [...basePath, ...issue.path]
      // A failed union says little by itself; its options' issues say what went wrong.
      if (issue.code === 'invalid_union' && issue.errors.length > 0) {
        for (const optionIssues of issue.errors) add(optionIssues, path)
        continue
      }
      let node = root
      for (const key of path) {
        if (typeof key === 'number') node = (node.items ??= [])[key] ??= { errors: [] }
        else node = (node.properties ??= {})[String(key)] ??= { errors: [] }
      }
      node.errors.push(issue.message)
    }
  }
  add(error.issues, [])
  return root
}

/** `['user', 'tags', 0]` → `user.tags[0]` */
export function toDotPath(path: readonly PropertyKey[]): string {
  let result = ''
  for (const key of path) {
    if (typeof key === 'number') result += `[${key}]`
    else if (typeof key === 'symbol') result += `[${String(key)}]`
    else if (/^[A-Za-z_$][\w$]*$/.test(key)) result += result ? `.${key}` : key
    else result += `[${JSON.stringify(key)}]`
  }
  return result
}

/** A human-readable summary, one issue per line. */
export function prettifyError(error: ZodError): string {
  const issues = [...error.issues].sort((a, b) => a.path.length - b.path.length)
  const lines: string[] = []
  for (const issue of issues) {
    lines.push(`✖ ${issue.message}`)
    if (issue.path.length > 0) lines.push(`  → at ${toDotPath(issue.path)}`)
  }
  return lines.join('\n')
}
