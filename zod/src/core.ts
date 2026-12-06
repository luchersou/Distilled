/**
 * The vocabulary every schema shares.
 *
 * Zod's central decision: a schema does not throw while it validates. It
 * receives a *payload* (`{ value, issues }`), writes the parsed value into it
 * and appends problems to `issues`. Only the outermost `parse()` turns the
 * collected issues into a thrown `ZodError`. That is how one parse can report
 * every problem in a large object at once, each with its path.
 *
 * A payload comes back synchronously when possible, and as a Promise only when
 * some step (an async refinement or transform) needs one. `parse()` runs in
 * sync mode and throws `ZodAsyncError` as soon as a Promise appears.
 * `parseAsync()` allows them.
 */
import type { ErrorMap, RawIssue } from './errors.ts'

export type MaybeAsync<T> = T | Promise<T>

export interface ParsePayload<T = unknown> {
  value: T
  issues: RawIssue[]
  /** Set by a step that wants the schema's checks skipped even if no issue says so (see `ZodPipe`). */
  aborted?: boolean
}

/** Options for one parse call. */
export interface ParseContext {
  /** Error map for this call only. Maps set on a schema or a check take priority. */
  readonly error?: ErrorMap | undefined
  /** Keep `input` on the issues. It is removed by default, because it can contain secrets. */
  readonly reportInput?: boolean | undefined
}

export interface ParseContextInternal extends ParseContext {
  /** `false` in `parse()`: any Promise is an error. `true` in `parseAsync()`. */
  readonly async?: boolean | undefined
}

export class ZodAsyncError extends Error {
  constructor() {
    super('Encountered Promise during synchronous parse. Use .parseAsync() instead.')
    this.name = 'ZodAsyncError'
  }
}

/**
 * Return this from a transform or refinement after adding an issue. It does not
 * matter what the value is: an issue was reported, so the parse fails anyway.
 */
export const NEVER: never = Object.freeze({ status: 'aborted' }) as never

export interface ZodConfig {
  /** Error map that applies to every parse, before the locale. */
  customError?: ErrorMap | undefined
  /** The last error map consulted, which produces the default messages. */
  localeError?: ErrorMap | undefined
}

export const globalConfig: ZodConfig = {}

/** Reads, or updates, the global configuration. */
export function config(newConfig?: Partial<ZodConfig>): ZodConfig {
  if (newConfig) Object.assign(globalConfig, newConfig)
  return globalConfig
}
