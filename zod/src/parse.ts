/**
 * The four entry points. They are the only place where issues become a
 * `ZodError`: everything below them works on payloads.
 */
import {
  config,
  ZodAsyncError,
  type MaybeAsync,
  type ParseContext,
  type ParseContextInternal,
  type ParsePayload,
} from './core.ts'
import { finalizeIssue, ZodError } from './errors.ts'
import type { output } from './schemas.ts'

/** The part of a schema the entry points need. */
interface Runnable {
  _zod: {
    readonly output: unknown
    run(payload: ParsePayload, ctx: ParseContextInternal): MaybeAsync<ParsePayload>
  }
}

export type SafeParseResult<T> =
  | { success: true; data: T; error?: never }
  | { success: false; data?: never; error: ZodError<T> }

function toResult<T>(payload: ParsePayload, ctx: ParseContext | undefined): SafeParseResult<T> {
  if (payload.issues.length === 0) return { success: true, data: payload.value as T }
  const issues = payload.issues.map((issue) => finalizeIssue(issue, ctx, config()))
  return { success: false, error: new ZodError<T>(issues) }
}

export function safeParse<T extends Runnable>(
  schema: T,
  value: unknown,
  ctx?: ParseContext,
): SafeParseResult<output<T>> {
  const result = schema._zod.run({ value, issues: [] }, { ...ctx, async: false })
  if (result instanceof Promise) throw new ZodAsyncError()
  return toResult(result, ctx)
}

export function parse<T extends Runnable>(schema: T, value: unknown, ctx?: ParseContext): output<T> {
  const result = safeParse(schema, value, ctx)
  if (!result.success) throw result.error
  return result.data
}

export async function safeParseAsync<T extends Runnable>(
  schema: T,
  value: unknown,
  ctx?: ParseContext,
): Promise<SafeParseResult<output<T>>> {
  const result = await schema._zod.run({ value, issues: [] }, { ...ctx, async: true })
  return toResult(result, ctx)
}

export async function parseAsync<T extends Runnable>(
  schema: T,
  value: unknown,
  ctx?: ParseContext,
): Promise<output<T>> {
  const result = await safeParseAsync(schema, value, ctx)
  if (!result.success) throw result.error
  return result.data
}
