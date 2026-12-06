/**
 * Turns an app's Schema (a flat map of path -> methods) into the nested
 * object shape of the client:
 *
 *   { '/users/:id': { $get: ... } }   ->   client.users[':id'].$get(...)
 *
 * No code is generated; this is all computed by the TypeScript compiler from
 * `typeof app`, so the client can never drift out of sync with the server.
 */
import type { Endpoint, UnionToIntersection } from '../types.ts'

/** A Response whose `json()` is typed with the route's output. */
export type ClientResponse<T> = Omit<Response, 'json'> & { json(): Promise<T> }

/** What every call accepts besides route params. */
export interface ClientRequestArgs {
  query?: Record<string, string>
  json?: unknown
}

type EndpointCall<E extends Endpoint> = {} extends E['input']
  ? (args?: ClientRequestArgs, init?: RequestInit) => Promise<ClientResponse<E['output']>>
  : (args: E['input'] & ClientRequestArgs, init?: RequestInit) => Promise<ClientResponse<E['output']>>

type MethodsClient<Methods> = {
  [M in keyof Methods]: Methods[M] extends Endpoint ? EndpointCall<Methods[M]> : never
}

/** `'/users/:id'` -> `{ users: { ':id': Value } }`; `'/'` -> `{ index: Value }`. */
type PathToChain<Path extends string, Value> = Path extends `/${infer Rest}`
  ? PathToChain<Rest, Value>
  : Path extends `${infer Head}/${infer Rest}`
    ? { [K in Head]: PathToChain<Rest, Value> }
    : { [K in Path extends '' ? 'index' : Path]: Value }

/**
 * Each path becomes its own nested object; intersecting them merges routes
 * that share a prefix (`users` gets both `$get` and `':id'`).
 */
export type Client<S> = UnionToIntersection<
  { [P in keyof S & string]: PathToChain<P, MethodsClient<S[P]>> }[keyof S & string]
>
