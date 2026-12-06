/**
 * Checks: the validations that run *after* a schema has accepted the type.
 *
 * `z.string()` only answers "is it a string?". Everything else (`.min(3)`,
 * `.email()`, `.refine(...)`) is a check object appended to the schema's
 * `def.checks`. Keeping them apart makes each schema's parser tiny, lets one
 * check serve several types (`minLength` works for strings and arrays), and
 * lets the schema decide *when* checks run: never on a value of the wrong type.
 *
 * A check reports a problem by pushing an issue with `continue: true`, so the
 * next checks still run and the user sees every problem at once ("too short"
 * *and* "not an email"). `abort: true` stops the remaining checks instead.
 */
import type { MaybeAsync, ParsePayload } from './core.ts'
import type { ErrorMap, RawIssue } from './errors.ts'
import * as regexes from './regexes.ts'
import { normalizeParams, type Params } from './util.ts'

export interface CheckDef {
  check: string
  error?: ErrorMap | undefined
  /** Stop the remaining checks when this one fails. */
  abort?: boolean | undefined
}

export interface ZodCheck<T = unknown> {
  _zod: {
    def: CheckDef
    // Method syntax on purpose: a ZodCheck<string> must fit in a list of ZodCheck<unknown>.
    check(payload: ParsePayload<T>): MaybeAsync<void>
  }
}

function createCheck<T>(
  def: CheckDef,
  check: (payload: ParsePayload<T>, inst: ZodCheck<T>) => MaybeAsync<void>,
): ZodCheck<T> {
  const inst: ZodCheck<T> = { _zod: { def, check: (payload) => check(payload, inst) } }
  return inst
}

export type CheckParams = Params<{ abort?: boolean }>

// ── Sizes ─────────────────────────────────────────────────────────────────

/** Strings and arrays are both measured by `.length`; the issue says which one failed. */
function lengthOrigin(input: unknown): string {
  return Array.isArray(input) ? 'array' : typeof input
}

type HasLength = { length: number }

export function minLength(minimum: number, params?: CheckParams): ZodCheck<HasLength> {
  const def = { check: 'min_length', ...normalizeParams(params) }
  return createCheck(def, (payload, inst) => {
    const input = payload.value
    if (input.length >= minimum) return
    const origin = lengthOrigin(input)
    payload.issues.push({ code: 'too_small', origin, minimum, inclusive: true, input, inst, continue: !def.abort })
  })
}

export function maxLength(maximum: number, params?: CheckParams): ZodCheck<HasLength> {
  const def = { check: 'max_length', ...normalizeParams(params) }
  return createCheck(def, (payload, inst) => {
    const input = payload.value
    if (input.length <= maximum) return
    const origin = lengthOrigin(input)
    payload.issues.push({ code: 'too_big', origin, maximum, inclusive: true, input, inst, continue: !def.abort })
  })
}

export function length(exact: number, params?: CheckParams): ZodCheck<HasLength> {
  const def = { check: 'length_equals', ...normalizeParams(params) }
  return createCheck(def, (payload, inst) => {
    const input = payload.value
    if (input.length === exact) return
    const origin = lengthOrigin(input)
    const common = { origin, inclusive: true, exact: true, input, inst, continue: !def.abort }
    if (input.length > exact) payload.issues.push({ code: 'too_big', maximum: exact, ...common })
    else payload.issues.push({ code: 'too_small', minimum: exact, ...common })
  })
}

// ── Numbers ───────────────────────────────────────────────────────────────

type Numeric = number | bigint

export function greaterThan(value: Numeric, inclusive: boolean, params?: CheckParams): ZodCheck<Numeric> {
  const def = { check: 'greater_than', ...normalizeParams(params) }
  return createCheck(def, (payload, inst) => {
    const input = payload.value
    if (inclusive ? input >= value : input > value) return
    const origin = typeof input
    payload.issues.push({ code: 'too_small', origin, minimum: value, inclusive, input, inst, continue: !def.abort })
  })
}

export function lessThan(value: Numeric, inclusive: boolean, params?: CheckParams): ZodCheck<Numeric> {
  const def = { check: 'less_than', ...normalizeParams(params) }
  return createCheck(def, (payload, inst) => {
    const input = payload.value
    if (inclusive ? input <= value : input < value) return
    const origin = typeof input
    payload.issues.push({ code: 'too_big', origin, maximum: value, inclusive, input, inst, continue: !def.abort })
  })
}

export function multipleOf(divisor: number, params?: CheckParams): ZodCheck<number> {
  const def = { check: 'multiple_of', ...normalizeParams(params) }
  return createCheck(def, (payload, inst) => {
    // The original uses a float-safe remainder, so that 0.3 is a multiple of 0.1.
    if (payload.value % divisor === 0) return
    payload.issues.push({ code: 'not_multiple_of', divisor, input: payload.value, inst, continue: !def.abort })
  })
}

/**
 * `.int()` is a *type* check in disguise: 1.5 is not "an int that is too
 * big", it is not an int at all. So the issue is `invalid_type` and it aborts.
 */
export function int(params?: CheckParams): ZodCheck<number> {
  const def = { check: 'number_format', ...normalizeParams(params) }
  return createCheck(def, (payload, inst) => {
    if (Number.isInteger(payload.value)) return
    payload.issues.push({ code: 'invalid_type', expected: 'int', input: payload.value, inst })
  })
}

// ── String formats ────────────────────────────────────────────────────────

/** Every string format reports the same `invalid_format` issue; only the test differs. */
function stringFormat(
  format: string,
  test: (input: string) => boolean,
  details: Partial<Extract<RawIssue, { code: 'invalid_format' }>>,
  params: CheckParams | undefined,
): ZodCheck<string> {
  const def = { check: 'string_format', ...normalizeParams(params) }
  return createCheck(def, (payload, inst) => {
    if (test(payload.value)) return
    const input = payload.value
    payload.issues.push({ code: 'invalid_format', format, ...details, input, inst, continue: !def.abort })
  })
}

export function regex(pattern: RegExp, params?: CheckParams, format = 'regex'): ZodCheck<string> {
  return stringFormat(
    format,
    (input) => {
      pattern.lastIndex = 0 // a /g regex remembers where it stopped
      return pattern.test(input)
    },
    { pattern: pattern.toString() },
    params,
  )
}

export const email = (params?: CheckParams) => regex(regexes.email, params, 'email')
export const uuid = (params?: CheckParams) => regex(regexes.uuid, params, 'uuid')

export function url(params?: CheckParams): ZodCheck<string> {
  // The platform already knows how to parse URLs; a regex would be worse.
  return stringFormat('url', (input) => URL.canParse(input.trim()), {}, params)
}

export const includes = (text: string, params?: CheckParams) =>
  stringFormat('includes', (input) => input.includes(text), { includes: text }, params)
export const startsWith = (prefix: string, params?: CheckParams) =>
  stringFormat('starts_with', (input) => input.startsWith(prefix), { prefix }, params)
export const endsWith = (suffix: string, params?: CheckParams) =>
  stringFormat('ends_with', (input) => input.endsWith(suffix), { suffix }, params)

// ── Overwrite ─────────────────────────────────────────────────────────────

/**
 * Replaces the value without changing its type: `.trim()`, `.toLowerCase()`.
 * Being a check (not a transform) means the schema stays a `ZodString` and
 * keeps its methods, so `.trim().min(1)` checks the trimmed string.
 */
export function overwrite<T>(fn: (value: T) => T): ZodCheck<T> {
  return createCheck({ check: 'overwrite' }, (payload) => {
    payload.value = fn(payload.value)
  })
}

// ── Refinements ───────────────────────────────────────────────────────────

export type RefineParams = Params<{
  abort?: boolean
  /** Where to report the issue, relative to the refined value (e.g. `['confirm']`). */
  path?: PropertyKey[]
  params?: Record<string, unknown>
}>

/** A custom rule. A falsy result, or a Promise of one, means failure. */
export function refine<T>(fn: (value: T) => unknown, params?: RefineParams): ZodCheck<T> {
  const def = { check: 'custom', ...normalizeParams(params) }
  return createCheck<T>(def, (payload, inst) => {
    const report = (ok: unknown) => {
      if (ok) return
      payload.issues.push({
        code: 'custom',
        input: payload.value,
        inst,
        path: [...(def.path ?? [])],
        ...(def.params && { params: def.params }),
        continue: !def.abort,
      })
    }
    const result = fn(payload.value)
    if (result instanceof Promise) return result.then(report)
    report(result)
  })
}

/** Passed to `superRefine` and `transform` callbacks so they can report any number of issues. */
export interface RefinementCtx<T = unknown> {
  readonly value: T
  addIssue(issue: string | IssueInput): void
}

/** What `addIssue` accepts: any issue without the parts zod fills in. `code` defaults to `'custom'`. */
export type IssueInput = RawIssue extends infer R
  ? R extends RawIssue
    ? Partial<Omit<R, 'inst' | 'schema'>>
    : never
  : never

export function createRefinementCtx<T>(payload: ParsePayload<T>, inst: RawIssue['inst']): RefinementCtx<T> {
  return {
    value: payload.value,
    addIssue(issue) {
      const raw = typeof issue === 'string' ? { message: issue } : issue
      payload.issues.push({ code: 'custom', input: payload.value, continue: true, ...raw, inst } as RawIssue)
    },
  }
}

export function superRefine<T>(fn: (value: T, ctx: RefinementCtx<T>) => void | Promise<void>): ZodCheck<T> {
  return createCheck<T>({ check: 'custom' }, (payload, inst) => fn(payload.value, createRefinementCtx(payload, inst)))
}
