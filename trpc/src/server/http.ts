/**
 * The HTTP handler: a Fetch API `Request` in, a `Response` out. Every
 * adapter (Node, Express, Next.js, AWS Lambda...) converts its own request
 * to this and back, so the protocol lives in one place.
 *
 *   GET  /trpc/post.byId?input={"id":1}                     query
 *   POST /trpc/post.create         body: {"title":"hi"}     mutation
 *   GET  /trpc/post.byId,user.me?batch=1&input={"0":{"id":1}}
 *                                                           a batch: one request, an array of responses
 *   GET  /trpc/onPost?input=...   (Accept: text/event-stream)  a subscription, answered with SSE
 *
 * Queries are GETs so that HTTP caches and CDNs can serve them; mutations
 * are POSTs because they change things. Calling a procedure with the wrong
 * method is a 405.
 *
 *   Request ─► parse path(s) and lazy inputs ─► createContext ─► call every procedure in parallel
 *                                                                 │
 *                  ┌──────────────────────────────────────────────┴───────────────────┐
 *                  ▼ query / mutation                                                  ▼ subscription
 *      { result: { data } } | { error } per call                          SSE stream of the async iterable
 *      status: the call's, or 207 if a batch disagrees
 */
import { getErrorShape, getTRPCErrorFromUnknown, TRPCError } from './error.ts'
import type { AnyProcedure, ProcedureType } from './procedure.ts'
import { getProcedureAtPath, type AnyRouter, type inferRouterContext } from './router.ts'
import { getHTTPStatusCode, type TRPCResponse } from './rpc.ts'
import { sseHeaders, sseStreamProducer } from './sse.ts'
import { transformTRPCResponse } from './transformer.ts'
import { isAsyncIterable, isObject, type MaybePromise } from './types.ts'

export interface TRPCRequestInfo {
  isBatchCall: boolean
  type: ProcedureType | 'unknown'
  calls: { path: string; procedure: AnyProcedure | null }[]
}

export interface CreateContextOptions {
  req: Request
  /** Headers to add to the response, such as `set-cookie`. */
  resHeaders: Headers
  info: TRPCRequestInfo
}

export interface FetchHandlerOptions<TRouter extends AnyRouter> {
  router: TRouter
  req: Request
  /** The path the handler is mounted on, such as `/trpc`. */
  endpoint: string
  createContext?: (opts: CreateContextOptions) => MaybePromise<inferRouterContext<TRouter>>
  /** Called for every failed call: log it, report it. Changes nothing in the response. */
  onError?: (opts: {
    error: TRPCError
    type: ProcedureType | 'unknown'
    path: string | undefined
    input: unknown
    ctx: inferRouterContext<TRouter> | undefined
    req: Request
  }) => void
  allowBatching?: boolean
}

const ACCEPTED_METHODS: Record<ProcedureType, string> = { query: 'GET', mutation: 'POST', subscription: 'GET' }

export async function fetchRequestHandler<TRouter extends AnyRouter>(opts: FetchHandlerOptions<TRouter>): Promise<Response> {
  const url = new URL(opts.req.url)
  const trimSlashes = (path: string) => path.replace(/^\/+|\/+$/g, '')
  const path = trimSlashes(trimSlashes(url.pathname).slice(trimSlashes(opts.endpoint).length))
  return resolveResponse({ ...opts, url, path })
}

async function resolveResponse<TRouter extends AnyRouter>(
  opts: FetchHandlerOptions<TRouter> & { url: URL; path: string },
): Promise<Response> {
  const { router, req, url } = opts
  const config = router._def._config
  const headers = new Headers()
  type $Context = inferRouterContext<TRouter>

  // ── Which calls is this request making? ──
  const isBatchCall = url.searchParams.get('batch') === '1'
  let paths: string[]
  try {
    paths = (isBatchCall ? opts.path.split(',') : [opts.path]).map((path) => decodeURIComponent(path))
  } catch (cause) {
    return errorResponse(new TRPCError({ code: 'BAD_REQUEST', message: 'Invalid URL-encoding in path', cause }))
  }
  const calls = paths.map((path) => ({ path, procedure: getProcedureAtPath(router, path) }))
  const types = new Set(calls.map((call) => call.procedure?._def.type).filter((type) => type !== undefined))
  const info: TRPCRequestInfo = { isBatchCall, calls, type: types.size === 1 ? [...types][0]! : 'unknown' }

  if (isBatchCall && opts.allowBatching === false) {
    return errorResponse(new TRPCError({ code: 'BAD_REQUEST', message: 'Batching is not enabled on the server' }))
  }

  // ── Inputs: read lazily, once, and only if a procedure asks for them ──
  // A request rejected by an auth middleware never has its body parsed.
  let inputsPromise: Promise<Record<number, unknown>> | null = null
  let inputs: Record<number, unknown> | undefined
  const getInputs = () =>
    (inputsPromise ??= readInputs().then(
      (value) => (inputs = value),
      (cause) => {
        throw new TRPCError({ code: 'BAD_REQUEST', message: cause instanceof Error ? cause.message : 'Invalid input', cause })
      },
    ))
  async function readInputs(): Promise<Record<number, unknown>> {
    const raw = req.method === 'GET' ? url.searchParams.get('input') : await req.text()
    if (!raw) return {}
    const json: unknown = JSON.parse(raw)
    if (!isBatchCall) return { 0: config.transformer.input.deserialize(json) }
    if (!isObject(json)) throw new Error('"input" needs to be an object when doing a batch call')
    const result: Record<number, unknown> = {}
    for (const index of paths.keys()) {
      if (json[index] !== undefined) result[index] = config.transformer.input.deserialize(json[index])
    }
    return result
  }

  // ── Context: once per request, shared by every call in a batch ──
  let ctx: $Context | undefined
  let ctxError: TRPCError | null = null
  try {
    ctx = await opts.createContext?.({ req, resHeaders: headers, info })
  } catch (cause) {
    ctxError = getTRPCErrorFromUnknown(cause)
  }

  // The client leaving (request aborted, or SSE body cancelled) aborts the procedures.
  const bodyCancelled = new AbortController()
  const signal = AbortSignal.any([req.signal, bodyCancelled.signal])

  const results = await Promise.all(
    calls.map(async ({ path, procedure }, index): Promise<{ ok: true; data: unknown } | { ok: false; error: TRPCError }> => {
      try {
        if (ctxError) throw ctxError
        if (!procedure) throw new TRPCError({ code: 'NOT_FOUND', message: `No procedure found on path "${path}"` })
        const type = procedure._def.type
        if (ACCEPTED_METHODS[type] !== req.method) {
          headers.set('allow', ACCEPTED_METHODS[type])
          throw new TRPCError({ code: 'METHOD_NOT_SUPPORTED', message: `Unsupported ${req.method}-request to ${type} procedure at path "${path}"` })
        }
        if (type === 'subscription' && isBatchCall) throw new TRPCError({ code: 'BAD_REQUEST', message: 'Cannot batch subscription calls' })

        const getRawInput = async () => {
          const input = (await getInputs())[index]
          if (type !== 'subscription') return input
          // A reconnecting client says where it stopped: hand it to the procedure.
          const lastEventId = req.headers.get('last-event-id') ?? url.searchParams.get('lastEventId')
          if (!lastEventId) return input
          return isObject(input) ? { ...input, lastEventId } : (input ?? { lastEventId })
        }
        const data = await procedure({ ctx, path, type, getRawInput, signal })
        if (type === 'subscription' && !isAsyncIterable(data)) {
          throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: `Subscription ${path} did not return an AsyncGenerator` })
        }
        return { ok: true, data }
      } catch (cause) {
        const error = getTRPCErrorFromUnknown(cause)
        opts.onError?.({ error, path, input: inputs?.[index], ctx, type: procedure?._def.type ?? 'unknown', req })
        return { ok: false, error }
      }
    }),
  )

  const shapeOf = (error: TRPCError, index: number) =>
    getErrorShape({ config, error, ctx, input: inputs?.[index], path: calls[index]?.path, type: calls[index]?.procedure?._def.type ?? 'unknown' })

  // ── A subscription: an SSE stream, even for an error ──
  const [first] = results
  if (!isBatchCall && first && calls[0]?.procedure?._def.type === 'subscription') {
    // A failure before the stream starts is sent as an event, not a status:
    // an EventSource cannot read the body of an error response.
    const iterable = first.ok
      ? (first.data as AsyncIterable<unknown>)
      : (async function* () {
          throw first.error
        })()
    for (const [key, value] of Object.entries(sseHeaders)) headers.set(key, value)
    const stream = sseStreamProducer({
      data: iterable,
      serialize: (value) => config.transformer.output.serialize(value),
      formatError: (cause) => {
        const error = getTRPCErrorFromUnknown(cause)
        // The generator failed mid-stream (an early failure was reported above).
        if (first.ok) opts.onError?.({ error, path: calls[0]?.path, input: inputs?.[0], ctx, type: 'subscription', req })
        return shapeOf(error, 0)
      },
      ping: config.sse?.ping,
      onCancel: () => bodyCancelled.abort(),
    })
    return new Response(stream, { status: 200, headers })
  }

  // ── Queries and mutations: JSON ──
  const responses: TRPCResponse[] = results.map((result, index) =>
    result.ok ? { result: { data: result.data } } : { error: shapeOf(result.error, index) },
  )
  const transformed = responses.map((response) => transformTRPCResponse(config.transformer, response))
  headers.set('content-type', 'application/json')
  return new Response(JSON.stringify(isBatchCall ? transformed : transformed[0]), {
    status: getHTTPStatusCode(responses),
    headers,
  })

  /** An error before any call could run: one error response for the whole request. */
  function errorResponse(error: TRPCError): Response {
    opts.onError?.({ error, path: undefined, input: undefined, ctx: undefined, type: 'unknown', req })
    const shape = getErrorShape({ config, error, ctx: undefined, input: undefined, path: undefined, type: 'unknown' })
    const body = transformTRPCResponse(config.transformer, { error: shape })
    return new Response(JSON.stringify(body), {
      status: getHTTPStatusCode([{ error: shape }]),
      headers: { 'content-type': 'application/json' },
    })
  }
}
