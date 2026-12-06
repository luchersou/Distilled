/**
 * `z.coerce.number()` is `z.number()` with `coerce: true`: the input goes
 * through `Number(input)` before the type check. Handy for form fields and
 * query strings, where everything arrives as a string.
 */
import { ZodBigInt, ZodBoolean, ZodDate, ZodNumber, ZodString } from './schemas.ts'
import { normalizeParams, type Params } from './util.ts'

export function string(params?: Params): ZodString {
  return new ZodString({ type: 'string', coerce: true, ...normalizeParams(params) })
}

export function number(params?: Params): ZodNumber {
  return new ZodNumber({ type: 'number', coerce: true, ...normalizeParams(params) })
}

export function bigint(params?: Params): ZodBigInt {
  return new ZodBigInt({ type: 'bigint', coerce: true, ...normalizeParams(params) })
}

/** Careful: `Boolean('false')` is `true`. Any non-empty string is. */
export function boolean(params?: Params): ZodBoolean {
  return new ZodBoolean({ type: 'boolean', coerce: true, ...normalizeParams(params) })
}

export function date(params?: Params): ZodDate {
  return new ZodDate({ type: 'date', coerce: true, ...normalizeParams(params) })
}
