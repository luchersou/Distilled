/**
 * Subscriptions over Server-Sent Events: one long GET response whose body
 * is a stream of text events.
 *
 *   event: connected            the procedure was found and ran its middlewares
 *   data: {}
 *
 *   data: {"text":"hi"}         one per value the async generator yields
 *
 *   id: 42                      a value wrapped in tracked(id, value) carries an id
 *   data: {"text":"hello"}
 *
 *   event: ping                 optional keep-alive while nothing happens
 *
 *   event: return               the generator finished: don't reconnect
 *
 *   event: serialized-error     the generator (or a middleware) threw
 *   data: {"code":-32001,...}
 *
 * SSE is plain HTTP, so it passes through proxies and needs no WebSocket
 * server. If the connection drops, the client reconnects and sends the last
 * id it saw; the procedure receives it as `input.lastEventId` and can resume
 * from there instead of starting over.
 *
 * This file holds both ends: the producer the server uses and the parser
 * the client's link uses.
 */
import { getTRPCErrorFromUnknown } from './error.ts'

// ── tracked() ────────────────────────────────────────────────────────────────

const trackedSymbol = Symbol()

export type TrackedEnvelope<TData> = [id: string, data: TData, marker: typeof trackedSymbol]

/** How the client receives a tracked event. */
export interface TrackedData<TData> {
  id: string
  data: TData
}

/** Gives an event an id, so a client that reconnects can say where it stopped. */
export function tracked<TData>(id: string, data: TData): TrackedEnvelope<TData> {
  if (id === '') throw new Error('`id` must not be an empty string as empty string is the same as not setting the id at all')
  if (/[\0\n\r]/.test(id)) throw new Error('`id` must not contain line breaks or null characters')
  return [id, data, trackedSymbol]
}

export function isTrackedEnvelope(value: unknown): value is TrackedEnvelope<unknown> {
  return Array.isArray(value) && value[2] === trackedSymbol
}

export type inferTrackedOutput<TData> = TData extends TrackedEnvelope<infer $Data> ? TrackedData<$Data> : TData

// ── Producer (server) ────────────────────────────────────────────────────────

export interface SSEvent {
  event?: string
  data: string
  id?: string
}

export const sseHeaders = {
  'Content-Type': 'text/event-stream',
  'Cache-Control': 'no-cache, no-transform',
  'X-Accel-Buffering': 'no',
  Connection: 'keep-alive',
} as const

export interface SSEStreamProducerOptions {
  data: AsyncIterable<unknown>
  serialize: (value: unknown) => unknown
  formatError: (error: unknown) => unknown
  ping?: { enabled: boolean; intervalMs?: number } | undefined
  /** Called when the client goes away, so the procedure's signal can abort. */
  onCancel?: () => void
}

const PING = Symbol('ping')

export function sseStreamProducer(opts: SSEStreamProducerOptions): ReadableStream<Uint8Array> {
  const pingMs = opts.ping?.enabled ? (opts.ping.intervalMs ?? 1000) : null

  async function* events(): AsyncGenerator<SSEvent> {
    yield { event: 'connected', data: '{}' }
    try {
      for await (const value of pingMs === null ? opts.data : withPing(opts.data, pingMs)) {
        if (value === PING) {
          yield { event: 'ping', data: '' }
        } else if (isTrackedEnvelope(value)) {
          yield { id: value[0], data: JSON.stringify(opts.serialize(value[1])) }
        } else {
          yield { data: JSON.stringify(opts.serialize(value)) ?? '' }
        }
      }
      yield { event: 'return', data: '' }
    } catch (cause) {
      // The client left and the signal aborted whatever the generator awaited: nobody to tell.
      if (cause instanceof Error && cause.name === 'AbortError') return
      const error = getTRPCErrorFromUnknown(cause)
      yield { event: 'serialized-error', data: JSON.stringify(opts.serialize(opts.formatError(error))) }
    }
  }

  const iterator = events()
  const encoder = new TextEncoder()
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { value, done } = await iterator.next()
      if (done) controller.close()
      else controller.enqueue(encoder.encode(formatSSEvent(value)))
    },
    cancel() {
      opts.onCancel?.()
      // Not awaited: a generator stuck on `await` only sees `return()` at its
      // next `yield`. The abort signal is what unblocks it.
      void iterator.return(undefined)
    },
  })
}

function formatSSEvent(event: SSEvent): string {
  let text = ''
  if (event.event !== undefined) text += `event: ${event.event}\n`
  // A data field cannot contain a newline: split it over several `data:` lines.
  for (const line of event.data.split('\n')) text += `data: ${line}\n`
  if (event.id !== undefined) text += `id: ${event.id}\n`
  return text + '\n'
}

/** Interleaves `PING` into an iterable whenever it stays quiet for `intervalMs`. */
async function* withPing<T>(iterable: AsyncIterable<T>, intervalMs: number): AsyncGenerator<T | typeof PING> {
  const iterator = iterable[Symbol.asyncIterator]()
  let pending: Promise<IteratorResult<T>> | null = null
  try {
    while (true) {
      if (!pending) {
        pending = iterator.next()
        // It may reject while we are paused on a ping; the race below still sees it.
        pending.catch(() => {})
      }
      let timer: ReturnType<typeof setTimeout> | undefined
      const ping = new Promise<typeof PING>((resolve) => (timer = setTimeout(() => resolve(PING), intervalMs)))
      const winner = await Promise.race([pending, ping])
      clearTimeout(timer)
      if (winner === PING) {
        yield PING
        continue
      }
      pending = null
      if (winner.done) return
      yield winner.value
    }
  } finally {
    await iterator.return?.()
  }
}

// ── Consumer (client) ────────────────────────────────────────────────────────

/**
 * Parses a `text/event-stream` body into events, following the HTML spec:
 * lines of `field: value`, an empty line ends an event, `data` lines join
 * with `\n`, lines starting with `:` are comments. The original client uses
 * the browser's `EventSource`, which does this parsing (and reconnects) on
 * its own; reading the body with `fetch` shows what it does, and lets tests
 * run against an in-process handler.
 */
export async function* readSSEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<SSEvent & { event: string }> {
  const decoder = new TextDecoder()
  let buffer = ''
  let event: { event?: string; data: string[]; id?: string } = { data: [] }
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true })
    let newline: number
    while ((newline = buffer.search(/\r\n|\n|\r/)) !== -1) {
      const line = buffer.slice(0, newline)
      buffer = buffer.slice(newline + (buffer.startsWith('\r\n', newline) ? 2 : 1))
      if (line === '') {
        if (event.data.length > 0 || event.event !== undefined) {
          const out: SSEvent & { event: string } = { event: event.event ?? 'message', data: event.data.join('\n') }
          if (event.id !== undefined) out.id = event.id
          yield out
        }
        event = { data: [] }
        continue
      }
      if (line.startsWith(':')) continue
      const colon = line.indexOf(':')
      const field = colon === -1 ? line : line.slice(0, colon)
      const value = colon === -1 ? '' : line.slice(colon + 1).replace(/^ /, '')
      if (field === 'data') event.data.push(value)
      else if (field === 'event') event.event = value
      else if (field === 'id') event.id = value
    }
  }
}
