/**
 * Everything reachable as `z.*`: one factory per schema type, plus the parse
 * functions, errors and types.
 *
 * The factories only build a def. All behavior is in the schema classes.
 */
import type { RefinementCtx } from './checks.ts'
import { config } from './core.ts'
import en from './locales/en.ts'
import {
  ZodAny,
  ZodArray,
  ZodBigInt,
  ZodBoolean,
  ZodCustom,
  ZodDate,
  ZodDiscriminatedUnion,
  ZodEnum,
  ZodIntersection,
  ZodLazy,
  ZodLiteral,
  ZodNever,
  ZodNull,
  ZodNullable,
  ZodNumber,
  ZodObject,
  ZodOptional,
  ZodPipe,
  ZodRecord,
  ZodString,
  ZodTransform,
  ZodTuple,
  ZodUndefined,
  ZodUnion,
  ZodUnknown,
  type Shape,
  type SomeType,
} from './schemas.ts'
import { normalizeParams, type Params, type Primitive } from './util.ts'

// English messages unless the app configures another locale.
config(en())

export * from './schemas.ts'
export * as coerce from './coerce.ts'
export type { output as infer } from './schemas.ts'
export { parse, parseAsync, safeParse, safeParseAsync, type SafeParseResult } from './parse.ts'
export { config, NEVER, ZodAsyncError, type ParseContext } from './core.ts'
export {
  flattenError,
  prettifyError,
  treeifyError,
  ZodError,
  type ErrorMap,
  type ErrorTree,
  type FlattenedError,
  type Issue,
} from './errors.ts'
export type { RefinementCtx, ZodCheck } from './checks.ts'
export { default as en } from './locales/en.ts'

// ── Primitives ────────────────────────────────────────────────────────────

export function string(params?: Params): ZodString {
  return new ZodString({ type: 'string', ...normalizeParams(params) })
}

export const email = (params?: Params) => string().email(params)
export const url = (params?: Params) => string().url(params)
export const uuid = (params?: Params) => string().uuid(params)

export function number(params?: Params): ZodNumber {
  return new ZodNumber({ type: 'number', ...normalizeParams(params) })
}

export const int = (params?: Params) => number().int(params)

export function bigint(params?: Params): ZodBigInt {
  return new ZodBigInt({ type: 'bigint', ...normalizeParams(params) })
}

export function boolean(params?: Params): ZodBoolean {
  return new ZodBoolean({ type: 'boolean', ...normalizeParams(params) })
}

export function date(params?: Params): ZodDate {
  return new ZodDate({ type: 'date', ...normalizeParams(params) })
}

function _null(params?: Params): ZodNull {
  return new ZodNull({ type: 'null', ...normalizeParams(params) })
}

function _undefined(params?: Params): ZodUndefined {
  return new ZodUndefined({ type: 'undefined', ...normalizeParams(params) })
}

export function any(): ZodAny {
  return new ZodAny({ type: 'any' })
}

export function unknown(): ZodUnknown {
  return new ZodUnknown({ type: 'unknown' })
}

export function never(params?: Params): ZodNever {
  return new ZodNever({ type: 'never', ...normalizeParams(params) })
}

// ── Literals and enums ────────────────────────────────────────────────────

export function literal<const T extends Primitive>(value: T | readonly T[], params?: Params): ZodLiteral<T> {
  const values = Array.isArray(value) ? (value as readonly T[]) : [value as T]
  return new ZodLiteral({ type: 'literal', values, ...normalizeParams(params) })
}

function _enum<const T extends readonly string[]>(values: T, params?: Params): ZodEnum<{ [K in T[number]]: K }> {
  const entries = Object.fromEntries(values.map((value) => [value, value])) as { [K in T[number]]: K }
  return new ZodEnum({ type: 'enum', entries, ...normalizeParams(params) })
}

// ── Containers ────────────────────────────────────────────────────────────

export function array<T extends SomeType>(element: T, params?: Params): ZodArray<T> {
  return new ZodArray({ type: 'array', element, ...normalizeParams(params) })
}

export function tuple<const T extends readonly SomeType[]>(items: T, params?: Params): ZodTuple<T> {
  return new ZodTuple({ type: 'tuple', items, ...normalizeParams(params) })
}

/** Unknown keys are dropped. */
export function object<S extends Shape>(shape: S, params?: Params): ZodObject<S> {
  return new ZodObject({ type: 'object', shape, ...normalizeParams(params) })
}

/** Unknown keys are an error. */
export function strictObject<S extends Shape>(shape: S, params?: Params): ZodObject<S> {
  return object(shape, params).strict()
}

/** Unknown keys are kept. */
export function looseObject<S extends Shape>(shape: S, params?: Params): ZodObject<S, ZodUnknown> {
  return object(shape, params).loose()
}

export function record<K extends SomeType, V extends SomeType>(
  keyType: K,
  valueType: V,
  params?: Params,
): ZodRecord<K, V> {
  return new ZodRecord({ type: 'record', keyType, valueType, ...normalizeParams(params) })
}

export function union<const T extends readonly SomeType[]>(options: T, params?: Params): ZodUnion<T> {
  return new ZodUnion({ type: 'union', options, ...normalizeParams(params) })
}

export function discriminatedUnion<const T extends readonly SomeType[], D extends string>(
  discriminator: D,
  options: T,
  params?: Params,
): ZodDiscriminatedUnion<T, D> {
  return new ZodDiscriminatedUnion({ type: 'union', options, discriminator, ...normalizeParams(params) })
}

export function intersection<A extends SomeType, B extends SomeType>(left: A, right: B): ZodIntersection<A, B> {
  return new ZodIntersection({ type: 'intersection', left, right })
}

// ── Wrappers ──────────────────────────────────────────────────────────────

export function optional<T extends SomeType>(innerType: T): ZodOptional<T> {
  return new ZodOptional({ type: 'optional', innerType })
}

export function nullable<T extends SomeType>(innerType: T): ZodNullable<T> {
  return new ZodNullable({ type: 'nullable', innerType })
}

export function lazy<T extends SomeType>(getter: () => T): ZodLazy<T> {
  return new ZodLazy({ type: 'lazy', getter })
}

// ── Transforms and pipes ──────────────────────────────────────────────────

export function transform<I = unknown, O = I>(
  fn: (input: I, ctx: RefinementCtx<I>) => O | Promise<O>,
): ZodTransform<Awaited<O>, I> {
  return new ZodTransform<Awaited<O>, I>({ type: 'transform', transform: fn as never })
}

export function pipe<A extends SomeType, B extends SomeType>(inSchema: A, outSchema: B): ZodPipe<A, B> {
  return new ZodPipe({ type: 'pipe', in: inSchema, out: outSchema })
}

/** Changes the input *before* the schema sees it: `pipe(transform(fn), schema)`. */
export function preprocess<B extends SomeType>(
  fn: (input: unknown, ctx: RefinementCtx<unknown>) => unknown,
  schema: B,
): ZodPipe<ZodTransform<unknown, unknown>, B> {
  return pipe(transform(fn), schema)
}

// ── Custom ────────────────────────────────────────────────────────────────

export function custom<T>(fn: (input: unknown) => unknown = () => true, params?: Params): ZodCustom<T> {
  return new ZodCustom<T>({ type: 'custom', fn, ...normalizeParams(params) })
}

function _instanceof<T extends abstract new (...args: any[]) => any>(
  cls: T,
  params: Params = `Input not instance of ${cls.name}`,
): ZodCustom<InstanceType<T>> {
  return custom<InstanceType<T>>((input) => input instanceof cls, params)
}

// Reserved words cannot be function names, but they can be export names: `z.null()`, `z.enum()`.
export { _enum as enum, _instanceof as instanceof, _null as null, _undefined as undefined }
