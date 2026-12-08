/**
 * Building requests and reading responses, shared by the HTTP links.
 *
 *   query     GET  {url}/{path}?input={json}
 *   mutation  POST {url}/{path}           body: {json}
 *   batch     same, with paths joined by ',' and `batch=1`; the inputs
 *             become an object keyed by position: {"0": ..., "1": ...}
 */
import type { ProcedureType } from '../../server/procedure.ts'
import type { AnyRouter } from '../../server/router.ts'
import { getDataTransformer, type CombinedDataTransformer, type DataTransformerOptions } from '../../server/transformer.ts'
import type { MaybePromise } from '../../server/types.ts'
import type { Operation } from './types.ts'

export type FetchEsque = (url: string, init: RequestInit) => Promise<Response>
export type HTTPHeaders = Record<string, string | undefined>

/**
 * The client must use the server's transformer, and the types know whether
 * the server has one: the option is required if it does, and forbidden if not.
 */
export type TransformerOptions<TRouter extends AnyRouter> = TRouter['_def']['_config']['$types']['transformer'] extends true
  ? { transformer: DataTransformerOptions }
  : { transformer?: undefined }

export type HTTPLinkOptions<TRouter extends AnyRouter> = {
  url: string
  /** Defaults to the global `fetch`. Tests pass one that calls the handler in-process. */
  fetch?: FetchEsque
  headers?: HTTPHeaders | ((opts: { opList: Operation[] }) => MaybePromise<HTTPHeaders>)
} & TransformerOptions<TRouter>

export interface ResolvedHTTPLinkOptions {
  url: string
  fetch: FetchEsque
  transformer: CombinedDataTransformer
}

export function resolveHTTPLinkOptions(opts: { url: string; fetch?: FetchEsque | undefined; transformer?: DataTransformerOptions | undefined }): ResolvedHTTPLinkOptions {
  return {
    url: opts.url,
    fetch: opts.fetch ?? ((url, init) => globalThis.fetch(url, init)),
    transformer: getDataTransformer(opts.transformer),
  }
}

type InputOptions = { input: unknown } | { inputs: unknown[] }

function getInput(opts: InputOptions & { transformer: CombinedDataTransformer }): unknown {
  if ('input' in opts) return opts.transformer.input.serialize(opts.input)
  return Object.fromEntries(opts.inputs.map((input, index) => [index, opts.transformer.input.serialize(input)]))
}

export function getUrl(opts: ResolvedHTTPLinkOptions & InputOptions & { path: string; type: ProcedureType }): string {
  const [base = '', search] = opts.url.split('?')
  let url = `${base.replace(/\/$/, '')}/${opts.path}`
  const params: string[] = search ? [search] : []
  if ('inputs' in opts) params.push('batch=1')
  if (opts.type !== 'mutation') {
    const input = getInput(opts)
    if (input !== undefined) params.push(`input=${encodeURIComponent(JSON.stringify(input))}`)
  }
  if (params.length) url += `?${params.join('&')}`
  return url
}

export interface HTTPResult {
  json: unknown
  response: Response
}

export async function httpRequest(
  opts: ResolvedHTTPLinkOptions &
    InputOptions & { path: string; type: ProcedureType; headers: HTTPHeaders; signal: AbortSignal | undefined },
): Promise<HTTPResult> {
  const isMutation = opts.type === 'mutation'
  const input = isMutation ? getInput(opts) : undefined
  const headers: HTTPHeaders = { ...(isMutation ? { 'content-type': 'application/json' } : {}), ...opts.headers }
  const response = await opts.fetch(getUrl(opts), {
    method: isMutation ? 'POST' : 'GET',
    headers: Object.fromEntries(Object.entries(headers).filter((entry): entry is [string, string] => entry[1] !== undefined)),
    body: input === undefined ? null : JSON.stringify(input),
    signal: opts.signal ?? null,
  })
  // Errors come back as JSON too, with a 4xx/5xx status: read the body either way.
  return { json: await response.json(), response }
}

export async function resolveHeaders(headers: HTTPLinkOptions<AnyRouter>['headers'], opList: Operation[]): Promise<HTTPHeaders> {
  if (!headers) return {}
  return typeof headers === 'function' ? await headers({ opList }) : headers
}
