/**
 * Validators. tRPC has none of its own: `.input(schema)` accepts whatever
 * shape a validation library has, and learns two types from it.
 *
 *   in   what the client must send      (z.string().transform(Number) → string)
 *   out  what the resolver receives     (                              → number)
 *
 * Three shapes cover the field:
 *   - Standard Schema (`~standard`), the common interface Zod 4, Valibot and
 *     ArkType implement. Its `types` property carries `in` and `out`.
 *   - an object with `parse(value)`, like older Zod or myzod.
 *   - a plain function `(value) => T` that throws on bad input.
 *
 * The original also knows Yup, Superstruct, scale-ts and ArkType's older
 * API; they are only more branches in `getParseFn`.
 */
import type { MaybePromise } from './types.ts'

export interface StandardSchemaV1<TIn = unknown, TOut = TIn> {
  readonly '~standard': {
    readonly version: 1
    readonly vendor: string
    readonly validate: (value: unknown) => MaybePromise<StandardSchemaV1.Result<TOut>>
    readonly types?: { readonly input: TIn; readonly output: TOut } | undefined
  }
}

export declare namespace StandardSchemaV1 {
  type Result<TOut> = { readonly value: TOut; readonly issues?: undefined } | { readonly issues: readonly Issue[] }
  interface Issue {
    readonly message: string
    readonly path?: readonly (PropertyKey | { readonly key: PropertyKey })[] | undefined
  }
}

export type ParserWithParse<T> = { parse: (value: unknown) => T }
export type ParserFunction<T> = (value: unknown) => MaybePromise<T>

export type Parser = StandardSchemaV1<any, any> | ParserWithParse<any> | ParserFunction<any>

export type inferParser<TParser extends Parser> =
  TParser extends StandardSchemaV1<infer $In, infer $Out>
    ? { in: $In; out: $Out }
    : TParser extends ParserWithParse<infer $T>
      ? { in: $T; out: $T }
      : TParser extends ParserFunction<infer $T>
        ? { in: $T; out: $T }
        : never

export type ParseFn<T> = (value: unknown) => MaybePromise<T>

/** Thrown when a Standard Schema reports issues; an errorFormatter can read them. */
export class StandardSchemaV1Error extends Error {
  readonly issues: readonly StandardSchemaV1.Issue[]
  constructor(issues: readonly StandardSchemaV1.Issue[]) {
    super(issues[0]?.message ?? 'Validation failed')
    this.name = 'StandardSchemaV1Error'
    this.issues = issues
  }
}

/** One calling convention for every kind of validator: parse or throw. */
export function getParseFn<T>(parser: Parser): ParseFn<T> {
  if ('~standard' in parser) {
    return async (value) => {
      const result = await parser['~standard'].validate(value)
      if (result.issues) throw new StandardSchemaV1Error(result.issues)
      return result.value
    }
  }
  if (typeof parser === 'function') return parser
  if (typeof parser.parse === 'function') return parser.parse.bind(parser)
  throw new Error('Could not find a validator fn')
}
