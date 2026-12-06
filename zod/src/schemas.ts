/**
 * Every schema type. They live in one file, as in the original, because they
 * reference each other: `ZodType.optional()` builds a `ZodOptional`, which
 * extends `ZodType`.
 *
 * A schema is three things:
 *
 *  1. A **def**: plain data describing it (`{ type: 'string', checks: [...] }`).
 *     Schemas are immutable. `.min(3)` returns a *new* schema whose def has
 *     one more check, built by `clone(def)`, so a base schema can be shared
 *     and extended freely.
 *  2. A **parser**, `_zod.parse(payload, ctx)`: checks the type and builds the
 *     output value. Containers call their children's `_zod.run` with a fresh
 *     payload and move the children's issues into their own, prefixing the
 *     path with the key. `_zod.run` is `parse` followed by the checks.
 *  3. Two **phantom types**, `_zod.output` and `_zod.input`, which exist only
 *     for the compiler. `z.infer<typeof schema>` reads `output`. Each class
 *     computes them from its children's types, so the static type is built by
 *     the same composition as the runtime parser, one class at a time.
 *
 * Everything lives under `_zod` so the public surface (`.parse`, `.min`...)
 * stays free for the API.
 */
import * as checks from './checks.ts'
import type { CheckParams, RefineParams, RefinementCtx, ZodCheck } from './checks.ts'
import {
  config,
  ZodAsyncError,
  type MaybeAsync,
  type ParseContext,
  type ParseContextInternal,
  type ParsePayload,
} from './core.ts'
import { finalizeIssue, ZodError, type ErrorMap, type Issue } from './errors.ts'
import * as parsing from './parse.ts'
import type { SafeParseResult } from './parse.ts'
import {
  aborted,
  defineLazy,
  isObject,
  pushPrefixed,
  type Flatten,
  type NoUndefined,
  type Primitive,
} from './util.ts'

// ── The base ──────────────────────────────────────────────────────────────

export interface ZodTypeDef {
  type: string
  checks?: ZodCheck<any>[] | undefined
  /** Error map for the issues this schema (or one of its checks) raises. */
  error?: ErrorMap | undefined
}

export interface ZodTypeInternals<O = unknown, I = unknown> {
  def: ZodTypeDef
  /** Type only: what a successful parse returns. Never set at runtime. */
  output: O
  /** Type only: what the schema accepts. Differs from `output` after a transform or a default. */
  input: I
  /** `'optional'` when the schema accepts `undefined`, so an object may leave the key out. */
  optin?: 'optional' | undefined
  /** `'optional'` when the schema may return `undefined`, so the key is optional in the output type. */
  optout?: 'optional' | undefined
  /** The exact values the schema accepts, when they are a finite set (literals, enums). */
  values?: Set<Primitive> | undefined
  /** For objects, the `values` of each property. Discriminated unions find options with it. */
  propValues?: Record<string, Set<Primitive>> | undefined
  /** Checks the type and builds the value. */
  parse(payload: ParsePayload, ctx: ParseContextInternal): MaybeAsync<ParsePayload>
  /** `parse`, then the checks. This is what parents call. */
  run(payload: ParsePayload, ctx: ParseContextInternal): MaybeAsync<ParsePayload>
}

/**
 * Any schema. Containers only need a child's internals, so the constraint is
 * structural (like the original's `$ZodType`) rather than the `ZodType` class.
 */
export interface SomeType {
  _zod: ZodTypeInternals<any, any>
}

export type output<T> = T extends { _zod: { output: any } } ? T['_zod']['output'] : unknown
export type input<T> = T extends { _zod: { input: any } } ? T['_zod']['input'] : unknown

declare const brandSymbol: unique symbol
/** A type-only tag: `string & Brand<'UserId'>` is not assignable from a plain `string`. */
export type Brand<B extends PropertyKey> = { [brandSymbol]: { [K in B]: true } }

export type Branded<T extends SomeType, B extends PropertyKey> = T & {
  _zod: { output: T['_zod']['output'] & Brand<B> }
}

/** The Standard Schema interface (https://standardschema.dev), shared by validation libraries. */
export interface StandardSchemaProps<I, O> {
  version: 1
  vendor: string
  validate(value: unknown): StandardResult<O> | Promise<StandardResult<O>>
  types?: { input: I; output: O }
}
type StandardResult<O> = { value: O; issues?: undefined } | { issues: readonly Issue[] }

/**
 * `O` and `I` are only a shorthand for annotations such as `z.ZodType<User>`.
 * The real types live in `Internals`, and methods read them with
 * `output<this>`. Schemas built from other schemas pass `any` for `O` and `I`:
 * spelling out their output in the `extends` clause would make TypeScript
 * evaluate it eagerly, and a recursive schema would come out as `unknown`.
 */
export class ZodType<
  out O = unknown,
  out I = unknown,
  out Internals extends ZodTypeInternals<O, I> = ZodTypeInternals<O, I>,
> {
  readonly _zod: Internals

  constructor(def: Internals['def']) {
    this._zod = { def } as unknown as Internals
    this._zod.parse = () => {
      throw new Error(`Schema "${def.type}" has no parser`)
    }
    this._zod.run = (payload, ctx) => {
      const result = this._zod.parse(payload, ctx)
      if (result instanceof Promise) {
        if (ctx.async === false) throw new ZodAsyncError()
        return result.then((result) => runChecks(this, result, ctx))
      }
      return runChecks(this, result, ctx)
    }
  }

  // ── Parsing ──

  // Typed from `this` rather than `O`, so `.brand()` (which only changes `_zod.output`) shows up.
  parse(data: unknown, params?: ParseContext): output<this> {
    return parsing.parse(this, data, params)
  }
  safeParse(data: unknown, params?: ParseContext): SafeParseResult<output<this>> {
    return parsing.safeParse(this, data, params)
  }
  parseAsync(data: unknown, params?: ParseContext): Promise<output<this>> {
    return parsing.parseAsync(this, data, params)
  }
  safeParseAsync(data: unknown, params?: ParseContext): Promise<SafeParseResult<output<this>>> {
    return parsing.safeParseAsync(this, data, params)
  }

  /** Lets libraries that accept any Standard Schema (form libraries, tRPC...) use this schema. */
  get '~standard'(): StandardSchemaProps<input<this>, output<this>> {
    const toStandard = (result: SafeParseResult<output<this>>): StandardResult<output<this>> =>
      result.success ? { value: result.data } : { issues: result.error.issues }
    return {
      version: 1,
      vendor: 'zod',
      validate: (value) => {
        try {
          return toStandard(this.safeParse(value))
        } catch (error) {
          // The interface has one `validate`; fall back to async only when the schema needs it.
          if (!(error instanceof ZodAsyncError)) throw error
          return this.safeParseAsync(value).then(toStandard)
        }
      },
    }
  }

  // ── Building new schemas ──

  /** Schemas are immutable: every method returns a copy made by this. */
  clone(def: ZodTypeDef = this._zod.def): this {
    const Schema = this.constructor as new (def: ZodTypeDef) => this
    return new Schema(def)
  }

  check(...newChecks: ZodCheck<output<this>>[]): this {
    return this.clone({ ...this._zod.def, checks: [...(this._zod.def.checks ?? []), ...newChecks] })
  }

  refine(fn: (value: output<this>) => unknown, params?: RefineParams): this {
    return this.check(checks.refine(fn, params))
  }

  superRefine(fn: (value: output<this>, ctx: RefinementCtx<output<this>>) => void | Promise<void>): this {
    return this.check(checks.superRefine(fn))
  }

  optional(): ZodOptional<this> {
    return new ZodOptional({ type: 'optional', innerType: this })
  }

  nullable(): ZodNullable<this> {
    return new ZodNullable({ type: 'nullable', innerType: this })
  }

  nullish(): ZodOptional<ZodNullable<this>> {
    return this.nullable().optional()
  }

  default(value: NoUndefined<output<this>> | (() => NoUndefined<output<this>>)): ZodDefault<this> {
    const defaultValue = typeof value === 'function' ? value : () => shallowClone(value)
    return new ZodDefault({ type: 'default', innerType: this, defaultValue: defaultValue as never })
  }

  catch(value: output<this> | ((ctx: CatchCtx) => output<this>)): ZodCatch<this> {
    const catchValue = typeof value === 'function' ? value : () => value
    return new ZodCatch({ type: 'catch', innerType: this, catchValue: catchValue as never })
  }

  array(): ZodArray<this> {
    return new ZodArray({ type: 'array', element: this })
  }

  or<T extends SomeType>(option: T): ZodUnion<[this, T]> {
    return new ZodUnion({ type: 'union', options: [this, option] })
  }

  and<T extends SomeType>(other: T): ZodIntersection<this, T> {
    return new ZodIntersection({ type: 'intersection', left: this, right: other })
  }

  /** `schema.transform(fn)` is `schema.pipe(z.transform(fn))`: transforms are schemas too. */
  transform<NewOut>(
    fn: (value: output<this>, ctx: RefinementCtx<output<this>>) => NewOut | Promise<NewOut>,
  ): ZodPipe<this, ZodTransform<Awaited<NewOut>, output<this>>> {
    return this.pipe(new ZodTransform<Awaited<NewOut>, output<this>>({ type: 'transform', transform: fn as never }))
  }

  pipe<T extends SomeType>(target: T): ZodPipe<this, T> {
    return new ZodPipe({ type: 'pipe', in: this, out: target })
  }

  /** Type only: nothing changes at runtime. */
  brand<B extends PropertyKey>(): Branded<this, B> {
    return this as Branded<this, B>
  }
}

/**
 * Runs a schema's checks after its parser.
 *
 * A check never sees a value that failed the type test, and stops seeing
 * values once an issue without `continue` appears. Async checks are chained
 * in order, so a check always sees the value the previous one left
 * (`.trim()` before `.min(1)`).
 */
function runChecks(inst: SomeType, payload: ParsePayload, ctx: ParseContextInternal): MaybeAsync<ParsePayload> {
  const list = inst._zod.def.checks
  if (!list?.length) return payload

  let isAborted = aborted(payload)
  const runOne = (check: ZodCheck<unknown>): MaybeAsync<void> => {
    if (isAborted) return
    const start = payload.issues.length
    const after = () => {
      // The schema's own error map is the fallback for its checks' messages.
      for (let i = start; i < payload.issues.length; i++) payload.issues[i]!.schema ??= inst
      isAborted = aborted(payload, start)
    }
    const result = check._zod.check(payload)
    if (result instanceof Promise) return result.then(after)
    after()
  }

  let pending: Promise<void> | undefined
  for (const check of list) {
    if (pending) {
      pending = pending.then(() => runOne(check))
      continue
    }
    const result = runOne(check)
    if (result instanceof Promise) {
      if (ctx.async === false) throw new ZodAsyncError()
      pending = result
    }
  }
  return pending ? pending.then(() => payload) : payload
}

function invalidType(payload: ParsePayload, expected: string, inst: SomeType): ParsePayload {
  payload.issues.push({ code: 'invalid_type', expected, input: payload.value, inst })
  return payload
}

/** Runs a child schema on a fresh payload and hands the result to `handle`, now or when it resolves. */
function runChild(
  schema: SomeType,
  value: unknown,
  ctx: ParseContextInternal,
  promises: Promise<void>[],
  handle: (result: ParsePayload) => void,
): void {
  const result = schema._zod.run({ value, issues: [] }, ctx)
  if (result instanceof Promise) promises.push(result.then(handle))
  else handle(result)
}

/** Returns the payload, or a Promise of it if some child was async. */
function settle(payload: ParsePayload, promises: Promise<void>[]): MaybeAsync<ParsePayload> {
  return promises.length ? Promise.all(promises).then(() => payload) : payload
}

function shallowClone<T>(value: T): T {
  if (Array.isArray(value)) return [...value] as T
  if (isObject(value)) return { ...value }
  return value
}

// ── Primitives ────────────────────────────────────────────────────────────

/** `coerce: true` converts the input with the JavaScript constructor before checking the type. */
interface CoercibleDef extends ZodTypeDef {
  coerce?: boolean | undefined
}

export interface ZodStringDef extends CoercibleDef {
  type: 'string'
}
export interface ZodStringInternals extends ZodTypeInternals<string, string> {
  def: ZodStringDef
}

export class ZodString extends ZodType<string, string, ZodStringInternals> {
  constructor(def: ZodStringDef) {
    super(def)
    this._zod.parse = (payload) => {
      if (def.coerce) {
        try {
          payload.value = String(payload.value)
        } catch {}
      }
      if (typeof payload.value === 'string') return payload
      return invalidType(payload, 'string', this)
    }
  }

  min(minimum: number, params?: CheckParams) {
    return this.check(checks.minLength(minimum, params))
  }
  max(maximum: number, params?: CheckParams) {
    return this.check(checks.maxLength(maximum, params))
  }
  length(exact: number, params?: CheckParams) {
    return this.check(checks.length(exact, params))
  }
  nonempty(params?: CheckParams) {
    return this.check(checks.minLength(1, params))
  }
  regex(pattern: RegExp, params?: CheckParams) {
    return this.check(checks.regex(pattern, params))
  }
  includes(text: string, params?: CheckParams) {
    return this.check(checks.includes(text, params))
  }
  startsWith(prefix: string, params?: CheckParams) {
    return this.check(checks.startsWith(prefix, params))
  }
  endsWith(suffix: string, params?: CheckParams) {
    return this.check(checks.endsWith(suffix, params))
  }
  email(params?: CheckParams) {
    return this.check(checks.email(params))
  }
  url(params?: CheckParams) {
    return this.check(checks.url(params))
  }
  uuid(params?: CheckParams) {
    return this.check(checks.uuid(params))
  }
  trim() {
    return this.check(checks.overwrite((value: string) => value.trim()))
  }
  toLowerCase() {
    return this.check(checks.overwrite((value: string) => value.toLowerCase()))
  }
  toUpperCase() {
    return this.check(checks.overwrite((value: string) => value.toUpperCase()))
  }
}

export interface ZodNumberDef extends CoercibleDef {
  type: 'number'
}
export interface ZodNumberInternals extends ZodTypeInternals<number, number> {
  def: ZodNumberDef
}

export class ZodNumber extends ZodType<number, number, ZodNumberInternals> {
  constructor(def: ZodNumberDef) {
    super(def)
    this._zod.parse = (payload) => {
      if (def.coerce) payload.value = Number(payload.value)
      // NaN and Infinity have type "number" but are almost never what the data meant.
      if (typeof payload.value === 'number' && Number.isFinite(payload.value)) return payload
      return invalidType(payload, 'number', this)
    }
  }

  gt(value: number, params?: CheckParams) {
    return this.check(checks.greaterThan(value, false, params))
  }
  gte(value: number, params?: CheckParams) {
    return this.check(checks.greaterThan(value, true, params))
  }
  min(value: number, params?: CheckParams) {
    return this.gte(value, params)
  }
  lt(value: number, params?: CheckParams) {
    return this.check(checks.lessThan(value, false, params))
  }
  lte(value: number, params?: CheckParams) {
    return this.check(checks.lessThan(value, true, params))
  }
  max(value: number, params?: CheckParams) {
    return this.lte(value, params)
  }
  positive(params?: CheckParams) {
    return this.gt(0, params)
  }
  nonnegative(params?: CheckParams) {
    return this.gte(0, params)
  }
  negative(params?: CheckParams) {
    return this.lt(0, params)
  }
  nonpositive(params?: CheckParams) {
    return this.lte(0, params)
  }
  int(params?: CheckParams) {
    return this.check(checks.int(params))
  }
  multipleOf(divisor: number, params?: CheckParams) {
    return this.check(checks.multipleOf(divisor, params))
  }
}

export interface ZodBigIntDef extends CoercibleDef {
  type: 'bigint'
}
export interface ZodBigIntInternals extends ZodTypeInternals<bigint, bigint> {
  def: ZodBigIntDef
}

export class ZodBigInt extends ZodType<bigint, bigint, ZodBigIntInternals> {
  constructor(def: ZodBigIntDef) {
    super(def)
    this._zod.parse = (payload) => {
      if (def.coerce) {
        try {
          payload.value = BigInt(payload.value as string)
        } catch {}
      }
      if (typeof payload.value === 'bigint') return payload
      return invalidType(payload, 'bigint', this)
    }
  }

  min(value: bigint, params?: CheckParams) {
    return this.check(checks.greaterThan(value, true, params))
  }
  max(value: bigint, params?: CheckParams) {
    return this.check(checks.lessThan(value, true, params))
  }
}

export interface ZodBooleanDef extends CoercibleDef {
  type: 'boolean'
}
export interface ZodBooleanInternals extends ZodTypeInternals<boolean, boolean> {
  def: ZodBooleanDef
}

export class ZodBoolean extends ZodType<boolean, boolean, ZodBooleanInternals> {
  constructor(def: ZodBooleanDef) {
    super(def)
    this._zod.parse = (payload) => {
      if (def.coerce) payload.value = Boolean(payload.value)
      if (typeof payload.value === 'boolean') return payload
      return invalidType(payload, 'boolean', this)
    }
  }
}

export interface ZodDateDef extends CoercibleDef {
  type: 'date'
}
export interface ZodDateInternals extends ZodTypeInternals<Date, Date> {
  def: ZodDateDef
}

export class ZodDate extends ZodType<Date, Date, ZodDateInternals> {
  constructor(def: ZodDateDef) {
    super(def)
    this._zod.parse = (payload) => {
      if (def.coerce) {
        try {
          payload.value = new Date(payload.value as string)
        } catch {}
      }
      // `new Date('nope')` is a Date whose time is NaN: reject it like NaN numbers.
      if (payload.value instanceof Date && !Number.isNaN(payload.value.getTime())) return payload
      return invalidType(payload, 'date', this)
    }
  }
}

export interface ZodNullInternals extends ZodTypeInternals<null, null> {}

export class ZodNull extends ZodType<null, null, ZodNullInternals> {
  constructor(def: ZodTypeDef) {
    super(def)
    this._zod.values = new Set([null])
    this._zod.parse = (payload) => (payload.value === null ? payload : invalidType(payload, 'null', this))
  }
}

export interface ZodUndefinedInternals extends ZodTypeInternals<undefined, undefined> {
  optin: 'optional'
  optout: 'optional'
}

export class ZodUndefined extends ZodType<undefined, undefined, ZodUndefinedInternals> {
  constructor(def: ZodTypeDef) {
    super(def)
    this._zod.optin = 'optional'
    this._zod.optout = 'optional'
    this._zod.values = new Set([undefined])
    this._zod.parse = (payload) => (payload.value === undefined ? payload : invalidType(payload, 'undefined', this))
  }
}

export class ZodAny extends ZodType<any, any> {
  constructor(def: ZodTypeDef) {
    super(def)
    this._zod.parse = (payload) => payload
  }
}

export class ZodUnknown extends ZodType<unknown, unknown> {
  constructor(def: ZodTypeDef) {
    super(def)
    this._zod.parse = (payload) => payload
  }
}

export class ZodNever extends ZodType<never, never> {
  constructor(def: ZodTypeDef) {
    super(def)
    this._zod.parse = (payload) => invalidType(payload, 'never', this)
  }
}

// ── Literals and enums ────────────────────────────────────────────────────

export interface ZodLiteralDef<T extends Primitive> extends ZodTypeDef {
  type: 'literal'
  values: readonly T[]
}
export interface ZodLiteralInternals<T extends Primitive> extends ZodTypeInternals<any, any> {
  output: T
  input: T
  def: ZodLiteralDef<T>
  values: Set<T>
}

export class ZodLiteral<out T extends Primitive = Primitive> extends ZodType<any, any, ZodLiteralInternals<T>> {
  constructor(def: ZodLiteralDef<T>) {
    super(def)
    const values = new Set(def.values)
    this._zod.values = values
    this._zod.parse = (payload) => {
      if (values.has(payload.value as T)) return payload
      payload.issues.push({ code: 'invalid_value', values: [...def.values], input: payload.value, inst: this })
      return payload
    }
  }

  get value(): T {
    if (this._zod.def.values.length !== 1) throw new Error('This literal has more than one value. Use .values')
    return this._zod.def.values[0]!
  }
  get values(): Set<T> {
    return this._zod.values
  }
}

type EnumLike = Readonly<Record<string, string>>

export interface ZodEnumDef<T extends EnumLike> extends ZodTypeDef {
  type: 'enum'
  entries: T
}
export interface ZodEnumInternals<T extends EnumLike> extends ZodTypeInternals<any, any> {
  output: T[keyof T]
  input: T[keyof T]
  def: ZodEnumDef<T>
  values: Set<T[keyof T]>
}

export class ZodEnum<T extends EnumLike = EnumLike> extends ZodType<any, any, ZodEnumInternals<T>> {
  constructor(def: ZodEnumDef<T>) {
    super(def)
    const options = Object.values(def.entries) as T[keyof T][]
    const values = new Set(options)
    this._zod.values = values
    this._zod.parse = (payload) => {
      if (values.has(payload.value as T[keyof T])) return payload
      payload.issues.push({ code: 'invalid_value', values: options, input: payload.value, inst: this })
      return payload
    }
  }

  /** `Role.enum.admin === 'admin'`: an object to reference values without typos. */
  get enum(): T {
    return this._zod.def.entries
  }
  get options(): T[keyof T][] {
    return Object.values(this._zod.def.entries) as T[keyof T][]
  }
}

// ── Arrays and tuples ─────────────────────────────────────────────────────

export interface ZodArrayDef<T extends SomeType> extends ZodTypeDef {
  type: 'array'
  element: T
}
export interface ZodArrayInternals<T extends SomeType> extends ZodTypeInternals<any, any> {
  output: T['_zod']['output'][]
  input: T['_zod']['input'][]
  def: ZodArrayDef<T>
}

export class ZodArray<out T extends SomeType = SomeType> extends ZodType<any, any, ZodArrayInternals<T>> {
  constructor(def: ZodArrayDef<T>) {
    super(def)
    this._zod.parse = (payload, ctx) => {
      const input = payload.value
      if (!Array.isArray(input)) return invalidType(payload, 'array', this)

      const output: unknown[] = new Array(input.length)
      payload.value = output
      const promises: Promise<void>[] = []
      input.forEach((item, index) => {
        runChild(def.element, item, ctx, promises, (result) => {
          if (result.issues.length) pushPrefixed(payload.issues, index, result.issues)
          output[index] = result.value
        })
      })
      return settle(payload, promises)
    }
  }

  get element(): T {
    return this._zod.def.element
  }
  min(minimum: number, params?: CheckParams) {
    return this.check(checks.minLength(minimum, params))
  }
  max(maximum: number, params?: CheckParams) {
    return this.check(checks.maxLength(maximum, params))
  }
  length(exact: number, params?: CheckParams) {
    return this.check(checks.length(exact, params))
  }
  nonempty(params?: CheckParams) {
    return this.check(checks.minLength(1, params))
  }
}

type TupleItems = readonly SomeType[]

export interface ZodTupleDef<T extends TupleItems> extends ZodTypeDef {
  type: 'tuple'
  items: T
}
export interface ZodTupleInternals<T extends TupleItems> extends ZodTypeInternals<any, any> {
  output: { -readonly [K in keyof T]: output<T[K]> }
  input: { -readonly [K in keyof T]: input<T[K]> }
  def: ZodTupleDef<T>
}

export class ZodTuple<out T extends TupleItems = TupleItems> extends ZodType<any, any, ZodTupleInternals<T>> {
  constructor(def: ZodTupleDef<T>) {
    super(def)
    this._zod.parse = (payload, ctx) => {
      const input = payload.value
      if (!Array.isArray(input)) return invalidType(payload, 'tuple', this)

      const items = def.items
      // Trailing optional items may be left out: [string, number?] accepts ['a'].
      let required = items.length
      while (required > 0 && items[required - 1]!._zod.optin === 'optional') required--
      const common = { origin: 'array', inclusive: true, input, inst: this }
      if (input.length < required) {
        payload.issues.push({ code: 'too_small', minimum: required, ...common })
        return payload
      }
      if (input.length > items.length) {
        payload.issues.push({ code: 'too_big', maximum: items.length, ...common })
        return payload
      }

      const output: unknown[] = []
      payload.value = output
      const promises: Promise<void>[] = []
      items.forEach((item, index) => {
        if (index >= input.length) return
        runChild(item, input[index], ctx, promises, (result) => {
          if (result.issues.length) pushPrefixed(payload.issues, index, result.issues)
          output[index] = result.value
        })
      })
      return settle(payload, promises)
    }
  }
}

// ── Objects ───────────────────────────────────────────────────────────────

/**
 * The schema of each property. A property may be a getter, which is how
 * recursive objects are written. The values are typed `any` on purpose (as in
 * the original): checking them against `SomeType` would make TypeScript
 * evaluate a recursive getter's type while it is still inferring it.
 */
export type Shape = { readonly [key: string]: any }

type OptionalIn = { _zod: { optin: 'optional' } }
type OptionalOut = { _zod: { optout: 'optional' } }

type CatchallType<C, T> = C extends SomeType ? { [key: string]: T } : {}

/**
 * The output type of an object: properties whose schema may return
 * `undefined` (`optout`) become optional keys. The input type does the same
 * with `optin`, which is how `.default()` makes a key optional in the input
 * but required in the output.
 */
// Property types are read as `S[K]['_zod']['output']` rather than `output<S[K]>`:
// a plain property access is evaluated lazily, which recursive schemas need.
export type ObjectOutput<S extends Shape, C = undefined> = Flatten<
  { -readonly [K in keyof S as S[K] extends OptionalOut ? never : K]: S[K]['_zod']['output'] } & {
    -readonly [K in keyof S as S[K] extends OptionalOut ? K : never]?: S[K]['_zod']['output']
  } & CatchallType<C, output<C>>
>
export type ObjectInput<S extends Shape, C = undefined> = Flatten<
  { -readonly [K in keyof S as S[K] extends OptionalIn ? never : K]: S[K]['_zod']['input'] } & {
    -readonly [K in keyof S as S[K] extends OptionalIn ? K : never]?: S[K]['_zod']['input']
  } & CatchallType<C, input<C>>
>

export interface ZodObjectDef<S extends Shape> extends ZodTypeDef {
  type: 'object'
  shape: S
  /**
   * What to do with keys that are not in the shape:
   * missing → drop them (strip), `ZodNever` → reject them (strict),
   * any other schema → validate and keep them (`ZodUnknown` for loose).
   */
  catchall?: SomeType | undefined
}
export interface ZodObjectInternals<S extends Shape, C> extends ZodTypeInternals<any, any> {
  output: ObjectOutput<S, C>
  input: ObjectInput<S, C>
  def: ZodObjectDef<S>
  propValues: Record<string, Set<Primitive>>
}

type Mask<S> = { [K in keyof S]?: true }

export class ZodObject<S extends Shape = Shape, C extends SomeType | undefined = undefined> extends ZodType<
  any,
  any,
  ZodObjectInternals<S, C>
> {
  constructor(def: ZodObjectDef<S>) {
    super(def)
    defineLazy(this._zod, 'propValues', () => {
      const propValues: Record<string, Set<Primitive>> = {}
      for (const key of Object.keys(def.shape)) {
        const values = (def.shape[key] as SomeType)._zod.values
        if (values) propValues[key] = values
      }
      return propValues
    })

    this._zod.parse = (payload, ctx) => {
      const input = payload.value
      if (!isObject(input)) return invalidType(payload, 'object', this)

      const output: Record<string, unknown> = {}
      payload.value = output
      const promises: Promise<void>[] = []
      const runKey = (key: string, schema: SomeType) => {
        runChild(schema, input[key], ctx, promises, (result) => {
          if (result.issues.length) pushPrefixed(payload.issues, key, result.issues)
          // A missing optional key stays missing; it does not become `key: undefined`.
          if (result.value !== undefined || key in input) output[key] = result.value
        })
      }

      const shape = def.shape
      for (const key of Object.keys(shape)) runKey(key, shape[key]!)

      const catchall = def.catchall
      if (catchall) {
        const unrecognized: string[] = []
        for (const key of Object.keys(input)) {
          if (Object.hasOwn(shape, key)) continue
          if (catchall instanceof ZodNever) unrecognized.push(key)
          else runKey(key, catchall)
        }
        if (unrecognized.length) {
          payload.issues.push({ code: 'unrecognized_keys', keys: unrecognized, input, inst: this })
        }
      }
      return settle(payload, promises)
    }
  }

  get shape(): S {
    return this._zod.def.shape
  }

  /** Reject unknown keys. */
  strict(): ZodObject<S, undefined> {
    return new ZodObject({ ...this._zod.def, catchall: new ZodNever({ type: 'never' }) })
  }
  /** Drop unknown keys (the default). */
  strip(): ZodObject<S, undefined> {
    return new ZodObject({ ...this._zod.def, catchall: undefined })
  }
  /** Keep unknown keys as they are. */
  loose(): ZodObject<S, ZodUnknown> {
    return new ZodObject({ ...this._zod.def, catchall: new ZodUnknown({ type: 'unknown' }) })
  }
  /** Validate unknown keys with `schema`. */
  catchall<T extends SomeType>(schema: T): ZodObject<S, T> {
    return new ZodObject({ ...this._zod.def, catchall: schema })
  }

  // The helpers below copy property *descriptors*, not values, so getters in
  // a recursive shape are not called while the new schema is being built.

  extend<U extends Shape>(shape: U): ZodObject<Flatten<Omit<S, keyof U> & U>, C> {
    const descriptors = { ...Object.getOwnPropertyDescriptors(this.shape), ...Object.getOwnPropertyDescriptors(shape) }
    return this.#withShape(descriptors)
  }

  pick<M extends Mask<S>>(mask: M): ZodObject<Flatten<Pick<S, Extract<keyof S, keyof M>>>, C> {
    return this.#withShape(this.#descriptors((key) => key in mask))
  }

  omit<M extends Mask<S>>(mask: M): ZodObject<Flatten<Omit<S, keyof M>>, C> {
    return this.#withShape(this.#descriptors((key) => !(key in mask)))
  }

  /** Every property becomes optional. */
  partial(): ZodObject<{ [K in keyof S]: ZodOptional<S[K]> }, C> {
    const shape = {}
    for (const key of Object.keys(this.shape)) {
      defineLazy(shape, key, () => new ZodOptional({ type: 'optional', innerType: this.shape[key] }))
    }
    return new ZodObject({ ...this._zod.def, shape }) as never
  }

  /** Undoes `.optional()` on every property. */
  required(): ZodObject<{ [K in keyof S]: S[K] extends ZodOptional<infer T> ? T : S[K] }, C> {
    const shape = {}
    for (const key of Object.keys(this.shape)) {
      defineLazy(shape, key, () => {
        const schema: SomeType = this.shape[key]
        return schema instanceof ZodOptional ? schema.unwrap() : schema
      })
    }
    return new ZodObject({ ...this._zod.def, shape }) as never
  }

  keyof(): ZodEnum<{ [K in keyof S & string]: K }> {
    const keys = Object.keys(this.shape)
    return new ZodEnum({ type: 'enum', entries: Object.fromEntries(keys.map((key) => [key, key])) }) as never
  }

  #descriptors(keep: (key: string) => boolean): PropertyDescriptorMap {
    const all = Object.getOwnPropertyDescriptors(this.shape)
    return Object.fromEntries(Object.entries(all).filter(([key]) => keep(key)))
  }

  #withShape<T>(descriptors: PropertyDescriptorMap): T {
    const shape = Object.defineProperties({}, descriptors) as Shape
    return new ZodObject({ ...this._zod.def, shape }) as T
  }
}

// ── Records ───────────────────────────────────────────────────────────────

export interface ZodRecordDef<K extends SomeType, V extends SomeType> extends ZodTypeDef {
  type: 'record'
  keyType: K
  valueType: V
}
export interface ZodRecordInternals<K extends SomeType, V extends SomeType> extends ZodTypeInternals<any, any> {
  output: Record<output<K> & PropertyKey, output<V>>
  input: Record<input<K> & PropertyKey, input<V>>
  def: ZodRecordDef<K, V>
}

export class ZodRecord<out K extends SomeType = SomeType, out V extends SomeType = SomeType> extends ZodType<
  any,
  any,
  ZodRecordInternals<K, V>
> {
  constructor(def: ZodRecordDef<K, V>) {
    super(def)
    this._zod.parse = (payload, ctx) => {
      const input = payload.value
      if (!isObject(input)) return invalidType(payload, 'record', this)

      const output: Record<PropertyKey, unknown> = {}
      payload.value = output
      const promises: Promise<void>[] = []
      const runValue = (key: PropertyKey, outputKey: PropertyKey) => {
        runChild(def.valueType, input[key], ctx, promises, (result) => {
          if (result.issues.length) pushPrefixed(payload.issues, key, result.issues)
          output[outputKey] = result.value
        })
      }

      const keyValues = def.keyType._zod.values
      if (keyValues) {
        // Keys from an enum or literals: the record is exhaustive, like the
        // `Record<'a' | 'b', V>` type it produces. Every key is required.
        for (const key of keyValues) {
          if (typeof key === 'string' || typeof key === 'number' || typeof key === 'symbol') runValue(key, key)
        }
        const unrecognized = Object.keys(input).filter((key) => !keyValues.has(key))
        if (unrecognized.length) {
          payload.issues.push({ code: 'unrecognized_keys', keys: unrecognized, input, inst: this })
        }
        return settle(payload, promises)
      }

      for (const key of Object.keys(input)) {
        const keyResult = def.keyType._zod.run({ value: key, issues: [] }, ctx)
        if (keyResult instanceof Promise) throw new Error('Async schemas are not supported as record keys')
        if (keyResult.issues.length) {
          const issues = keyResult.issues.map((issue) => finalizeIssue(issue, ctx, config()))
          payload.issues.push({ code: 'invalid_key', origin: 'record', issues, input: key, path: [key], inst: this })
          continue
        }
        // The key schema may transform the key (e.g. `.toLowerCase()`).
        runValue(key, keyResult.value as PropertyKey)
      }
      return settle(payload, promises)
    }
  }
}

// ── Unions and intersections ──────────────────────────────────────────────

type Options = readonly SomeType[]

/** `'optional'` if any of the schemas has `optin`/`optout` set to `'optional'`. */
type AnyOptional<T extends SomeType, P extends 'optin' | 'optout'> = [
  T extends SomeType ? (T['_zod'][P] extends 'optional' ? true : never) : never,
] extends [never]
  ? undefined
  : 'optional'

function defineUnionProps(inst: SomeType, options: Options): void {
  const anyOptional = (prop: 'optin' | 'optout') =>
    options.some((option) => option._zod[prop] === 'optional') ? 'optional' : undefined
  defineLazy(inst._zod, 'optin', () => anyOptional('optin'))
  defineLazy(inst._zod, 'optout', () => anyOptional('optout'))
  defineLazy(inst._zod, 'values', () =>
    options.every((option) => option._zod.values)
      ? new Set(options.flatMap((option) => [...option._zod.values!]))
      : undefined,
  )
}

export interface ZodUnionDef<T extends Options> extends ZodTypeDef {
  type: 'union'
  options: T
}
export interface ZodUnionInternals<T extends Options> extends ZodTypeInternals<any, any> {
  output: output<T[number]>
  input: input<T[number]>
  def: ZodUnionDef<T>
  optin: AnyOptional<T[number], 'optin'>
  optout: AnyOptional<T[number], 'optout'>
}

/**
 * Tries every option on its own copy of the input; the first one without
 * issues wins. Since no option can affect the others, union parsing needs no
 * backtracking.
 */
export class ZodUnion<out T extends Options = Options> extends ZodType<any, any, ZodUnionInternals<T>> {
  constructor(def: ZodUnionDef<T>) {
    super(def)
    defineUnionProps(this, def.options)
    this._zod.parse = (payload, ctx) => {
      const results: MaybeAsync<ParsePayload>[] = []
      for (const option of def.options) {
        const result = option._zod.run({ value: payload.value, issues: [] }, ctx)
        if (!(result instanceof Promise) && result.issues.length === 0) return result
        results.push(result)
      }
      if (results.every((result) => !(result instanceof Promise))) {
        return handleUnionResults(results as ParsePayload[], payload, this, ctx)
      }
      return Promise.all(results).then((results) => handleUnionResults(results, payload, this, ctx))
    }
  }

  get options(): T {
    return this._zod.def.options
  }
}

function handleUnionResults(
  results: ParsePayload[],
  final: ParsePayload,
  inst: SomeType,
  ctx: ParseContextInternal,
): ParsePayload {
  const match = results.find((result) => result.issues.length === 0)
  if (match) return match

  // If only one option got past its type check (`"ab"` against string.min(5) | number),
  // that option's issues are more useful than a generic "Invalid input".
  const nonAborted = results.filter((result) => !aborted(result))
  if (nonAborted.length === 1) return nonAborted[0]!

  const errors = results.map((result) => result.issues.map((issue) => finalizeIssue(issue, ctx, config())))
  final.issues.push({ code: 'invalid_union', errors, input: final.value, inst })
  return final
}

export interface ZodDiscriminatedUnionDef<T extends Options, D extends string> extends ZodTypeDef {
  type: 'union'
  options: T
  discriminator: D
}
export interface ZodDiscriminatedUnionInternals<T extends Options, D extends string>
  extends ZodTypeInternals<any, any> {
  output: output<T[number]>
  input: input<T[number]>
  def: ZodDiscriminatedUnionDef<T, D>
}

/**
 * A union of objects that share a key with a distinct literal value in each
 * (`type: 'circle' | 'square'`). Instead of trying every option, it reads that
 * key and runs only the matching option: faster, and the errors are about the
 * right option.
 */
export class ZodDiscriminatedUnion<out T extends Options = Options, out D extends string = string> extends ZodType<
  any,
  any,
  ZodDiscriminatedUnionInternals<T, D>
> {
  constructor(def: ZodDiscriminatedUnionDef<T, D>) {
    super(def)
    defineUnionProps(this, def.options)

    // Built on first parse, so options may be lazy or recursive.
    let byValue: Map<Primitive, SomeType> | undefined
    const lookup = () => {
      if (byValue) return byValue
      const map = new Map<Primitive, SomeType>()
      def.options.forEach((option, index) => {
        const values = option._zod.propValues?.[def.discriminator]
        if (!values?.size) throw new Error(`Invalid discriminated union option at index ${index}`)
        for (const value of values) {
          if (map.has(value)) throw new Error(`Duplicate discriminator value "${String(value)}"`)
          map.set(value, option)
        }
      })
      return (byValue = map)
    }

    this._zod.parse = (payload, ctx) => {
      const input = payload.value
      if (!isObject(input)) return invalidType(payload, 'object', this)
      const option = lookup().get(input[def.discriminator] as Primitive)
      if (option) return option._zod.run(payload, ctx)
      payload.issues.push({
        code: 'invalid_union',
        errors: [],
        note: 'No matching discriminator',
        discriminator: def.discriminator,
        input,
        path: [def.discriminator],
        inst: this,
      })
      return payload
    }
  }

  get options(): T {
    return this._zod.def.options
  }
}

export interface ZodIntersectionDef<A extends SomeType, B extends SomeType> extends ZodTypeDef {
  type: 'intersection'
  left: A
  right: B
}
export interface ZodIntersectionInternals<A extends SomeType, B extends SomeType> extends ZodTypeInternals<any, any> {
  output: output<A> & output<B>
  input: input<A> & input<B>
  def: ZodIntersectionDef<A, B>
}

/** Parses the input with both schemas, then deep-merges the two outputs. */
export class ZodIntersection<out A extends SomeType = SomeType, out B extends SomeType = SomeType> extends ZodType<
  any,
  any,
  ZodIntersectionInternals<A, B>
> {
  constructor(def: ZodIntersectionDef<A, B>) {
    super(def)
    this._zod.parse = (payload, ctx) => {
      const left = def.left._zod.run({ value: payload.value, issues: [] }, ctx)
      const right = def.right._zod.run({ value: payload.value, issues: [] }, ctx)
      if (left instanceof Promise || right instanceof Promise) {
        return Promise.all([left, right]).then(([left, right]) => mergeIntersection(payload, left, right))
      }
      return mergeIntersection(payload, left, right)
    }
  }
}

function mergeIntersection(final: ParsePayload, left: ParsePayload, right: ParsePayload): ParsePayload {
  final.issues.push(...left.issues, ...right.issues)
  if (aborted(final)) return final
  const merged = mergeValues(left.value, right.value)
  // Not a validation issue: two schemas that disagree on a value is a bug in the schema.
  if (!merged.valid) throw new Error(`Unmergeable intersection. Error path: ${JSON.stringify(merged.path)}`)
  final.value = merged.data
  return final
}

type MergeResult = { valid: true; data: unknown } | { valid: false; path: PropertyKey[] }

/**
 * Each side of an intersection strips the keys it does not know, so the two
 * outputs are merged back into one. Equal values merge to themselves; objects
 * and arrays merge key by key; anything else is a conflict.
 */
function mergeValues(a: unknown, b: unknown): MergeResult {
  if (Object.is(a, b)) return { valid: true, data: a }
  if (a instanceof Date && b instanceof Date && a.getTime() === b.getTime()) return { valid: true, data: a }
  if (isObject(a) && isObject(b)) {
    const data: Record<PropertyKey, unknown> = { ...a, ...b }
    for (const key of Object.keys(b)) {
      if (!(key in a)) continue
      const merged = mergeValues(a[key], b[key])
      if (!merged.valid) return { valid: false, path: [key, ...merged.path] }
      data[key] = merged.data
    }
    return { valid: true, data }
  }
  if (Array.isArray(a) && Array.isArray(b) && a.length === b.length) {
    const data: unknown[] = []
    for (let i = 0; i < a.length; i++) {
      const merged = mergeValues(a[i], b[i])
      if (!merged.valid) return { valid: false, path: [i, ...merged.path] }
      data.push(merged.data)
    }
    return { valid: true, data }
  }
  return { valid: false, path: [] }
}

// ── Wrappers ──────────────────────────────────────────────────────────────

export interface ZodOptionalDef<T extends SomeType> extends ZodTypeDef {
  type: 'optional'
  innerType: T
}
export interface ZodOptionalInternals<T extends SomeType> extends ZodTypeInternals<any, any> {
  output: output<T> | undefined
  input: input<T> | undefined
  def: ZodOptionalDef<T>
  optin: 'optional'
  optout: 'optional'
}

export class ZodOptional<out T extends SomeType = SomeType> extends ZodType<any, any, ZodOptionalInternals<T>> {
  constructor(def: ZodOptionalDef<T>) {
    super(def)
    this._zod.optin = 'optional'
    this._zod.optout = 'optional'
    defineLazy(this._zod, 'values', () => {
      const values = def.innerType._zod.values
      return values ? new Set([...values, undefined]) : undefined
    })
    this._zod.parse = (payload, ctx) => {
      // An inner `.default()` must still see `undefined` to replace it.
      if (payload.value === undefined && def.innerType._zod.optin !== 'optional') return payload
      return def.innerType._zod.run(payload, ctx)
    }
  }

  unwrap(): T {
    return this._zod.def.innerType
  }
}

export interface ZodNullableDef<T extends SomeType> extends ZodTypeDef {
  type: 'nullable'
  innerType: T
}
export interface ZodNullableInternals<T extends SomeType> extends ZodTypeInternals<any, any> {
  output: output<T> | null
  input: input<T> | null
  def: ZodNullableDef<T>
  optin: T['_zod']['optin']
  optout: T['_zod']['optout']
}

export class ZodNullable<out T extends SomeType = SomeType> extends ZodType<any, any, ZodNullableInternals<T>> {
  constructor(def: ZodNullableDef<T>) {
    super(def)
    defineLazy(this._zod, 'optin', () => def.innerType._zod.optin)
    defineLazy(this._zod, 'optout', () => def.innerType._zod.optout)
    defineLazy(this._zod, 'values', () => {
      const values = def.innerType._zod.values
      return values ? new Set([...values, null]) : undefined
    })
    this._zod.parse = (payload, ctx) => {
      if (payload.value === null) return payload
      return def.innerType._zod.run(payload, ctx)
    }
  }

  unwrap(): T {
    return this._zod.def.innerType
  }
}

export interface ZodDefaultDef<T extends SomeType> extends ZodTypeDef {
  type: 'default'
  innerType: T
  defaultValue: () => NoUndefined<output<T>>
}
export interface ZodDefaultInternals<T extends SomeType> extends ZodTypeInternals<any, any> {
  output: NoUndefined<output<T>>
  input: input<T> | undefined
  def: ZodDefaultDef<T>
  /** The key may be missing in the input... */
  optin: 'optional'
  /** ...but is always present in the output. */
  optout?: undefined
}

export class ZodDefault<out T extends SomeType = SomeType> extends ZodType<any, any, ZodDefaultInternals<T>> {
  constructor(def: ZodDefaultDef<T>) {
    super(def)
    this._zod.optin = 'optional'
    this._zod.parse = (payload, ctx) => {
      // The default is an *output* value: it is returned as is, not parsed.
      if (payload.value === undefined) {
        payload.value = def.defaultValue()
        return payload
      }
      return def.innerType._zod.run(payload, ctx)
    }
  }

  removeDefault(): T {
    return this._zod.def.innerType
  }
}

export interface CatchCtx {
  error: ZodError
  input: unknown
}

export interface ZodCatchDef<T extends SomeType> extends ZodTypeDef {
  type: 'catch'
  innerType: T
  catchValue(ctx: CatchCtx): output<T>
}
export interface ZodCatchInternals<T extends SomeType> extends ZodTypeInternals<any, any> {
  output: output<T>
  input: input<T>
  def: ZodCatchDef<T>
  optin: T['_zod']['optin']
  optout: T['_zod']['optout']
}

/** Replaces a failed parse with a fallback value. The issues are discarded. */
export class ZodCatch<out T extends SomeType = SomeType> extends ZodType<any, any, ZodCatchInternals<T>> {
  constructor(def: ZodCatchDef<T>) {
    super(def)
    defineLazy(this._zod, 'optin', () => def.innerType._zod.optin)
    defineLazy(this._zod, 'optout', () => def.innerType._zod.optout)
    this._zod.parse = (payload, ctx) => {
      const input = payload.value
      const handle = (result: ParsePayload) => {
        if (result.issues.length === 0) {
          payload.value = result.value
          return payload
        }
        const error = new ZodError(result.issues.map((issue) => finalizeIssue(issue, ctx, config())))
        payload.value = def.catchValue({ error, input })
        return payload
      }
      const result = def.innerType._zod.run({ value: input, issues: [] }, ctx)
      return result instanceof Promise ? result.then(handle) : handle(result)
    }
  }

  removeCatch(): T {
    return this._zod.def.innerType
  }
}

// ── Transforms and pipes ──────────────────────────────────────────────────

export interface ZodTransformDef<O, I> extends ZodTypeDef {
  type: 'transform'
  transform(input: I, ctx: RefinementCtx<I>): MaybeAsync<O>
}
export interface ZodTransformInternals<O, I> extends ZodTypeInternals<any, any> {
  output: O
  input: I
  def: ZodTransformDef<O, I>
}

/**
 * A schema that accepts anything and returns `fn(input)`. It is not meant to
 * be used alone: it goes after a schema in a pipe, which only calls it with a
 * value that schema already validated.
 */
export class ZodTransform<out O = unknown, out I = unknown> extends ZodType<any, any, ZodTransformInternals<O, I>> {
  constructor(def: ZodTransformDef<O, I>) {
    super(def)
    this._zod.parse = (payload, ctx) => {
      const output = def.transform(payload.value as I, checks.createRefinementCtx(payload as ParsePayload<I>, this))
      if (output instanceof Promise) {
        if (ctx.async === false) throw new ZodAsyncError()
        return output.then((output) => {
          payload.value = output
          return payload
        })
      }
      payload.value = output
      return payload
    }
  }
}

export interface ZodPipeDef<A extends SomeType, B extends SomeType> extends ZodTypeDef {
  type: 'pipe'
  in: A
  out: B
}
export interface ZodPipeInternals<A extends SomeType, B extends SomeType> extends ZodTypeInternals<any, any> {
  output: output<B>
  input: input<A>
  def: ZodPipeDef<A, B>
  optin: A['_zod']['optin']
  optout: B['_zod']['optout']
}

/**
 * Runs `in`, then feeds its output to `out`. The pipe's input type is `in`'s
 * input and its output type is `out`'s output. Transforms, `preprocess` and
 * "validate, then convert, then validate again" are all pipes.
 */
export class ZodPipe<out A extends SomeType = SomeType, out B extends SomeType = SomeType> extends ZodType<
  any,
  any,
  ZodPipeInternals<A, B>
> {
  constructor(def: ZodPipeDef<A, B>) {
    super(def)
    defineLazy(this._zod, 'optin', () => def.in._zod.optin)
    defineLazy(this._zod, 'optout', () => def.out._zod.optout)
    this._zod.parse = (payload, ctx) => {
      const left = def.in._zod.run(payload, ctx)
      if (left instanceof Promise) return left.then((left) => handlePipe(left, def.out, ctx))
      return handlePipe(left, def.out, ctx)
    }
  }

  get in(): A {
    return this._zod.def.in
  }
  get out(): B {
    return this._zod.def.out
  }
}

function handlePipe(left: ParsePayload, next: SomeType, ctx: ParseContextInternal): MaybeAsync<ParsePayload> {
  // `next` expects the first schema's output, so it never sees a value that failed.
  if (left.issues.length) {
    left.aborted = true
    return left
  }
  return next._zod.run({ value: left.value, issues: left.issues }, ctx)
}

// ── Lazy and custom ───────────────────────────────────────────────────────

export interface ZodLazyDef<T extends SomeType> extends ZodTypeDef {
  type: 'lazy'
  getter: () => T
}
export interface ZodLazyInternals<T extends SomeType> extends ZodTypeInternals<any, any> {
  output: output<T>
  input: input<T>
  def: ZodLazyDef<T>
  optin: T['_zod']['optin']
  optout: T['_zod']['optout']
}

/**
 * Defers creating the schema until the first parse. A recursive schema refers
 * to itself before it exists; `z.lazy(() => Category)` delays the reference
 * until it does.
 */
export class ZodLazy<out T extends SomeType = SomeType> extends ZodType<any, any, ZodLazyInternals<T>> {
  #inner: T | undefined

  constructor(def: ZodLazyDef<T>) {
    super(def)
    defineLazy(this._zod, 'optin', () => this.unwrap()._zod.optin)
    defineLazy(this._zod, 'optout', () => this.unwrap()._zod.optout)
    defineLazy(this._zod, 'values', () => this.unwrap()._zod.values)
    defineLazy(this._zod, 'propValues', () => this.unwrap()._zod.propValues)
    this._zod.parse = (payload, ctx) => this.unwrap()._zod.run(payload, ctx)
  }

  unwrap(): T {
    return (this.#inner ??= this._zod.def.getter())
  }
}

export interface ZodCustomDef extends ZodTypeDef {
  type: 'custom'
  fn(input: unknown): unknown
}
export interface ZodCustomInternals<O> extends ZodTypeInternals<any, any> {
  output: O
  input: O
  def: ZodCustomDef
}

/** A schema made from a predicate, for types zod has no schema for (`z.instanceof(URL)`). */
export class ZodCustom<out O = unknown> extends ZodType<any, any, ZodCustomInternals<O>> {
  constructor(def: ZodCustomDef) {
    super(def)
    this._zod.parse = (payload, ctx) => {
      const report = (ok: unknown) => {
        if (!ok) payload.issues.push({ code: 'custom', input: payload.value, inst: this })
        return payload
      }
      const result = def.fn(payload.value)
      if (result instanceof Promise) {
        if (ctx.async === false) throw new ZodAsyncError()
        return result.then(report)
      }
      return report(result)
    }
  }
}
