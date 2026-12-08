import type { StandardSchemaV1 } from '../src/server/parser.ts'
import { fetchRequestHandler, type FetchHandlerOptions } from '../src/server/http.ts'
import type { AnyRouter } from '../src/server/router.ts'

/**
 * A minimal Standard Schema, so the tests need no validation library.
 * `check` returns the parsed value, or a string describing the problem.
 */
export function schema<TIn, TOut = TIn>(check: (value: unknown) => TOut | { issue: string }): StandardSchemaV1<TIn, TOut> {
  return {
    '~standard': {
      version: 1,
      vendor: 'test',
      validate(value) {
        const result = check(value)
        if (result && typeof result === 'object' && 'issue' in result) return { issues: [{ message: result.issue }] }
        return { value: result as TOut }
      },
    },
  }
}

export const string = schema<string>((v) => (typeof v === 'string' ? v : { issue: 'Expected string' }))
export const number = schema<number>((v) => (typeof v === 'number' ? v : { issue: 'Expected number' }))

/** `{ id: string }` on the wire, `{ id: number }` in the resolver: in and out differ. */
export const idFromString = schema<{ id: string }, { id: number }>((v) => {
  const id = (v as { id?: unknown } | undefined)?.id
  return typeof id === 'string' && /^\d+$/.test(id) ? { id: Number(id) } : { issue: 'id must be a numeric string' }
})

export function object<T extends Record<string, StandardSchemaV1<any, any>>>(
  shape: T,
): StandardSchemaV1<
  { [K in keyof T]: NonNullable<T[K]['~standard']['types']>['input'] },
  { [K in keyof T]: NonNullable<T[K]['~standard']['types']>['output'] }
> {
  return {
    '~standard': {
      version: 1,
      vendor: 'test',
      async validate(value) {
        if (typeof value !== 'object' || value === null) return { issues: [{ message: 'Expected object' }] }
        const out: Record<string, unknown> = {}
        for (const [key, field] of Object.entries(shape)) {
          const result = await field['~standard'].validate((value as Record<string, unknown>)[key])
          if (result.issues) return { issues: result.issues.map((issue) => ({ ...issue, path: [key] })) }
          out[key] = result.value
        }
        return { value: out as never }
      },
    },
  }
}

/** A `fetch` that calls the handler in-process, and remembers the requests it saw. */
export function createLocalFetch<TRouter extends AnyRouter>(
  opts: Omit<FetchHandlerOptions<TRouter>, 'req' | 'endpoint'>,
): { fetch: (url: string, init: RequestInit) => Promise<Response>; requests: Request[] } {
  const requests: Request[] = []
  return {
    requests,
    fetch: async (url, init) => {
      const req = new Request(url, init)
      requests.push(req)
      return fetchRequestHandler({ ...opts, req, endpoint: '/trpc' })
    },
  }
}

export const URL_BASE = 'http://localhost/trpc'

export const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms))
