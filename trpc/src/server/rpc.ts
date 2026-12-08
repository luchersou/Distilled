/**
 * The wire format: JSON-RPC 2.0 error codes and the envelopes every
 * response uses, whatever the transport (HTTP, SSE, WebSocket).
 *
 *   success  { "result": { "data": <output> } }
 *   failure  { "error": { "code": -32004, "message": "...", "data": { "code": "NOT_FOUND", "httpStatus": 404, "path": "post.byId" } } }
 *
 * The numeric code is JSON-RPC's. The string code in `data` is tRPC's and is
 * what application code checks; `httpStatus` is the status a lone HTTP
 * response carries.
 */

export const TRPC_ERROR_CODES_BY_KEY = {
  PARSE_ERROR: -32700,
  BAD_REQUEST: -32600,
  INTERNAL_SERVER_ERROR: -32603,
  NOT_IMPLEMENTED: -32603,
  BAD_GATEWAY: -32603,
  SERVICE_UNAVAILABLE: -32603,
  GATEWAY_TIMEOUT: -32603,
  UNAUTHORIZED: -32001,
  PAYMENT_REQUIRED: -32002,
  FORBIDDEN: -32003,
  NOT_FOUND: -32004,
  METHOD_NOT_SUPPORTED: -32005,
  TIMEOUT: -32008,
  CONFLICT: -32009,
  PRECONDITION_FAILED: -32012,
  PAYLOAD_TOO_LARGE: -32013,
  UNSUPPORTED_MEDIA_TYPE: -32015,
  UNPROCESSABLE_CONTENT: -32022,
  PRECONDITION_REQUIRED: -32028,
  TOO_MANY_REQUESTS: -32029,
  CLIENT_CLOSED_REQUEST: -32099,
} as const

export type TRPC_ERROR_CODE_KEY = keyof typeof TRPC_ERROR_CODES_BY_KEY
export type TRPC_ERROR_CODE_NUMBER = (typeof TRPC_ERROR_CODES_BY_KEY)[TRPC_ERROR_CODE_KEY]

export const JSONRPC2_TO_HTTP_CODE: Record<TRPC_ERROR_CODE_KEY, number> = {
  PARSE_ERROR: 400,
  BAD_REQUEST: 400,
  UNAUTHORIZED: 401,
  PAYMENT_REQUIRED: 402,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  METHOD_NOT_SUPPORTED: 405,
  TIMEOUT: 408,
  CONFLICT: 409,
  PRECONDITION_FAILED: 412,
  PAYLOAD_TOO_LARGE: 413,
  UNSUPPORTED_MEDIA_TYPE: 415,
  UNPROCESSABLE_CONTENT: 422,
  PRECONDITION_REQUIRED: 428,
  TOO_MANY_REQUESTS: 429,
  CLIENT_CLOSED_REQUEST: 499,
  INTERNAL_SERVER_ERROR: 500,
  NOT_IMPLEMENTED: 501,
  BAD_GATEWAY: 502,
  SERVICE_UNAVAILABLE: 503,
  GATEWAY_TIMEOUT: 504,
}

/**
 * Errors worth retrying: the server or something in front of it failed, not
 * the request. The subscription link reconnects on these.
 */
export const retryableRpcCodes: readonly number[] = [TRPC_ERROR_CODES_BY_KEY.INTERNAL_SERVER_ERROR]

export interface TRPCErrorShape<TData extends object = object> {
  code: TRPC_ERROR_CODE_NUMBER
  message: string
  data: TData
}

export interface TRPCSuccessResponse<TData> {
  result: { type?: 'data'; data: TData }
}

export interface TRPCErrorResponse<TShape = TRPCErrorShape> {
  error: TShape
}

export type TRPCResponse<TData = unknown, TShape = TRPCErrorShape> =
  | TRPCSuccessResponse<TData>
  | TRPCErrorResponse<TShape>

/**
 * The status of an HTTP response. A batch answers several calls with one
 * response: if they agree, that status; if not, `207 Multi-Status`, and
 * each item says how it went.
 */
export function getHTTPStatusCode(responses: TRPCResponse[]): number {
  const statuses = new Set(
    responses.map((res) => ('error' in res ? ((res.error.data as { httpStatus?: number }).httpStatus ?? 500) : 200)),
  )
  if (statuses.size !== 1) return 207
  return statuses.values().next().value ?? 200
}
