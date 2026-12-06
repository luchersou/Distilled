/**
 * Shared types: handlers, the app's environment, and the type-level parsing
 * that powers both typed route params and the RPC client.
 */
import type { Context } from './context.ts'

// ---------------------------------------------------------------------------
// Environment and handlers
// ---------------------------------------------------------------------------

/**
 * Describes app-wide typed state. `Variables` are values middleware put on
 * the context (`c.set('user', ...)`) for later handlers to read (`c.get`).
 */
export interface Env {
  Variables?: object
}

export type BlankEnv = {}

export type Next = () => Promise<void>

/**
 * A route handler. `P` is the route's path, used to type `c.req.param()`.
 * `R` is the exact Response type it returns, which the RPC client reads.
 */
export type Handler<E extends Env = any, P extends string = any, R extends Response = Response> = (
  c: Context<E, P>,
  next: Next,
) => R | Promise<R>

/** A middleware: does work around `await next()`, may return a Response early. */
export type MiddlewareHandler<E extends Env = any, P extends string = string> = (
  c: Context<E, P>,
  next: Next,
) => Promise<Response | void>

export type ErrorHandler<E extends Env = any> = (err: Error, c: Context<E>) => Response | Promise<Response>

export type NotFoundHandler<E extends Env = any> = (c: Context<E>) => Response | Promise<Response>

/** How handlers are stored at runtime, once their precise types no longer matter. */
export type AnyHandler = (c: Context<any, any>, next: Next) => Response | void | Promise<Response | void>

// ---------------------------------------------------------------------------
// Typed responses
// ---------------------------------------------------------------------------

// A type-only brand. At runtime a TypedResponse is an ordinary Response.
declare const responseBrand: unique symbol

/**
 * A Response that remembers, at the type level, what its body contains.
 * `c.json({ id: 1 })` returns `TypedResponse<{ id: number }, 'json'>`, and
 * that type flows from the handler into the app's Schema.
 */
export interface TypedResponse<T, Format extends string = string> extends Response {
  readonly [responseBrand]: { body: T; format: Format }
}

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

type ParamKey<Segment> = Segment extends `:${infer Name}` ? Name : never

/**
 * `'/users/:id/posts/:postId'` -> `'id' | 'postId'`. When the path is just
 * `string` (e.g. in a generic middleware), any key is allowed.
 */
export type ParamKeys<Path extends string> = string extends Path
  ? string
  : Path extends `${infer Head}/${infer Rest}`
    ? ParamKey<Head> | ParamKeys<Rest>
    : ParamKey<Path>

/** Type-level twin of the runtime `mergePath`. */
export type MergePath<Base extends string, Sub extends string> = Sub extends '/'
  ? Base
  : Base extends '/'
    ? Sub
    : `${Base}${Sub}`

// ---------------------------------------------------------------------------
// Schema: the type-level record of every route, read by the RPC client
// ---------------------------------------------------------------------------

/**
 * Example: `{ '/users/:id': { $get: { input: { param: { id: string } }; output: User } } }`.
 * It exists only in types; at runtime the app has a plain route list.
 */
export interface Endpoint {
  input: object
  output: unknown
}

export type Simplify<T> = { [K in keyof T]: T[K] } & {}

type InputOf<Path extends string> = [ParamKeys<Path>] extends [never]
  ? {}
  : { param: Record<ParamKeys<Path>, string> }

/** The JSON body types a handler can return; `unknown` if it returns no JSON. */
type OutputOf<R> = [ExtractJson<R>] extends [never] ? unknown : ExtractJson<R>
type ExtractJson<R> = R extends TypedResponse<infer T, 'json'> ? T : never

/** The schema `S` plus one more route. */
export type AddRoute<S, Method extends string, Path extends string, R> = Simplify<
  S & { [P in Path]: { [M in `$${Method}`]: { input: InputOf<Path>; output: OutputOf<R> } } }
>

/** Moves every route of a sub-app's schema under a prefix (used by `app.route`). */
export type PrefixSchema<S, Prefix extends string> = {
  [P in keyof S & string as MergePath<Prefix, P>]: S[P]
}

export type UnionToIntersection<U> = (U extends unknown ? (arg: U) => void : never) extends (
  arg: infer I,
) => void
  ? I
  : never
