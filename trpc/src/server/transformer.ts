/**
 * Data transformers: what lets a `Date` leave the server and arrive as a
 * `Date`, not a string.
 *
 *   client                                   server
 *   input ── input.serialize ──► JSON ──► input.deserialize ──► procedure
 *   output ◄─ output.deserialize ◄── JSON ◄── output.serialize ◄─ procedure
 *
 * Only the payloads pass through the transformer (`input`, `result.data`,
 * `error`), never the envelope, so `{ result: { data } }` stays readable by
 * anything that speaks JSON. The client must use the same transformer as the
 * server: in v11 it is an option of the links, and the client's types make
 * it required when the server's router has one.
 */
import type { TRPCErrorShape, TRPCResponse } from './rpc.ts'
import { isObject } from './types.ts'

export interface DataTransformer {
  serialize(object: any): any
  deserialize(object: any): any
}

/** Inputs and outputs may use different transformers (rarely needed). */
export interface CombinedDataTransformer {
  input: DataTransformer
  output: DataTransformer
}

export type DataTransformerOptions = DataTransformer | CombinedDataTransformer

export function getDataTransformer(transformer: DataTransformerOptions | undefined): CombinedDataTransformer {
  if (!transformer) return defaultTransformer
  if ('input' in transformer) return transformer
  return { input: transformer, output: transformer }
}

const identity: DataTransformer = { serialize: (value) => value, deserialize: (value) => value }
export const defaultTransformer: CombinedDataTransformer = { input: identity, output: identity }

/** Server side: serialize the payload of a response, leaving the envelope as is. */
export function transformTRPCResponse(transformer: CombinedDataTransformer, response: TRPCResponse): TRPCResponse {
  if ('error' in response) return { error: transformer.output.serialize(response.error) }
  return { result: { ...response.result, data: transformer.output.serialize(response.result.data) } }
}

export type TransformedResult<TData> =
  | { ok: true; result: { type?: 'data'; data: TData } }
  | { ok: false; error: { error: TRPCErrorShape } }

/** Client side: check the envelope, then deserialize its payload. */
export function transformResult<TData>(response: unknown, transformer: DataTransformer): TransformedResult<TData> {
  if (isObject(response) && 'error' in response) {
    const error = transformer.deserialize(response.error)
    if (!isObject(error) || typeof error.code !== 'number') throw new Error('Unable to transform response from server')
    return { ok: false, error: { error: error as unknown as TRPCErrorShape } }
  }
  if (isObject(response) && isObject(response.result)) {
    return { ok: true, result: { ...response.result, data: transformer.deserialize(response.result.data) } }
  }
  throw new Error('Unable to transform response from server')
}
