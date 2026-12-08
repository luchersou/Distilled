/**
 * `httpSubscriptionLink`: subscriptions over Server-Sent Events.
 *
 *   connecting ──► GET {url}/{path}?input=...  (Accept: text/event-stream)
 *        ▲              │ event: connected   → onStarted, state 'pending'
 *        │              │ data / id          → onData (remember the last id)
 *        │              │ event: return      → onComplete, done
 *        │              │ event: serialized-error
 *        │              │     retryable (5xx) → reconnect
 *        │              │     otherwise       → onError, done
 *        └── connection lost: wait, reconnect with input.lastEventId = last id seen
 *
 * The original hands the URL to an `EventSource`, which parses the stream
 * and reconnects by itself, and only watches its events. Doing it with
 * `fetch` shows the protocol, and lets the tests use an in-process handler.
 */
import { observable } from '../../server/observable.ts'
import type { AnyRouter } from '../../server/router.ts'
import { retryableRpcCodes, type TRPCErrorShape } from '../../server/rpc.ts'
import { readSSEvents } from '../../server/sse.ts'
import { isObject } from '../../server/types.ts'
import { TRPCClientError } from '../error.ts'
import { getUrl, resolveHTTPLinkOptions, type HTTPLinkOptions } from './http-utils.ts'
import type { TRPCConnectionState, TRPCLink } from './types.ts'

export type HTTPSubscriptionLinkOptions<TRouter extends AnyRouter> = Omit<HTTPLinkOptions<TRouter>, 'headers'> & {
  /** How long to wait before reconnecting after a dropped connection. */
  reconnectDelayMs?: number
}

/** A tracked subscription resumes where it stopped: the server reads `lastEventId` from the input. */
function inputWithLastEventId(input: unknown, lastEventId: string | undefined): unknown {
  if (!lastEventId) return input
  if (input !== undefined && !isObject(input)) return input
  return { ...input, lastEventId }
}

class FatalError extends Error {}

export function httpSubscriptionLink<TRouter extends AnyRouter>(opts: HTTPSubscriptionLinkOptions<TRouter>): TRPCLink<TRouter> {
  const resolved = resolveHTTPLinkOptions(opts)
  const reconnectDelayMs = opts.reconnectDelayMs ?? 1000

  return () =>
    ({ op }) =>
      observable((observer) => {
        if (op.type !== 'subscription') throw new Error('httpSubscriptionLink only supports subscriptions')

        const abort = new AbortController()
        const signal = op.signal ? AbortSignal.any([op.signal, abort.signal]) : abort.signal
        let lastEventId: string | undefined
        let lastState: TRPCConnectionState<TRPCClientError<TRouter>>['state'] | null = null

        const setState = (state: TRPCConnectionState<TRPCClientError<TRouter>>) => {
          if (state.state === lastState && state.error === null) return
          lastState = state.state
          observer.next({ result: state })
        }

        async function connect(): Promise<'done' | 'retry'> {
          const url = getUrl({ ...resolved, type: 'subscription', path: op.path, input: inputWithLastEventId(op.input, lastEventId) })
          const response = await resolved.fetch(url, { method: 'GET', headers: { accept: 'text/event-stream' }, signal })
          // Like EventSource: a response that is not an event stream is fatal, not retried.
          if (!response.ok || !response.body) throw new FatalError(`Unexpected response: HTTP ${response.status}`)

          for await (const event of readSSEvents(response.body)) {
            switch (event.event) {
              case 'connected':
                observer.next({ result: { type: 'started' } })
                setState({ type: 'state', state: 'pending', error: null })
                break
              case 'ping':
                break
              case 'return':
                return 'done'
              case 'serialized-error': {
                const shape = resolved.transformer.output.deserialize(JSON.parse(event.data)) as TRPCErrorShape
                const error = TRPCClientError.from<TRouter>({ error: shape })
                if (!retryableRpcCodes.includes(shape.code)) throw error
                setState({ type: 'state', state: 'connecting', error })
                return 'retry'
              }
              default: {
                const data = event.data === '' ? undefined : resolved.transformer.output.deserialize(JSON.parse(event.data))
                if (event.id) {
                  lastEventId = event.id
                  observer.next({ result: { id: event.id, data: { id: event.id, data } } })
                } else {
                  observer.next({ result: { data } })
                }
              }
            }
          }
          return 'retry' // the stream ended without `return`: the connection dropped
        }

        void (async () => {
          setState({ type: 'state', state: 'connecting', error: null })
          while (!signal.aborted) {
            try {
              if ((await connect()) === 'done') break
            } catch (cause) {
              if (signal.aborted) return
              if (cause instanceof FatalError || cause instanceof TRPCClientError) {
                observer.error(TRPCClientError.from<TRouter>(cause))
                return
              }
              // A network error: report it and try again.
              setState({ type: 'state', state: 'connecting', error: TRPCClientError.from<TRouter>(cause) })
            }
            if (signal.aborted) return
            await new Promise((resolve) => setTimeout(resolve, reconnectDelayMs))
          }
          if (signal.aborted) return
          observer.next({ result: { type: 'stopped' } })
          setState({ type: 'state', state: 'idle', error: null })
          observer.complete()
        })()

        return () => abort.abort()
      })
}
