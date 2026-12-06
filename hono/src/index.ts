export { Hono, type HonoOptions, type HandlerInterface } from './hono.ts'
export { Context } from './context.ts'
export { HonoRequest } from './request.ts'
export { compose } from './compose.ts'
export { HTTPException } from './http-exception.ts'
export type {
  Env,
  Handler,
  MiddlewareHandler,
  ErrorHandler,
  NotFoundHandler,
  Next,
  TypedResponse,
  ParamKeys,
} from './types.ts'

export { METHOD_ALL, UnsupportedPathError, type Router, type RouteMatch, type Params } from './router/router.ts'
export { TrieRouter } from './router/trie-router.ts'
export { LinearRouter } from './router/linear-router.ts'
export { SmartRouter } from './router/smart-router.ts'

export { logger } from './middleware/logger.ts'
export { hc, type ClientOptions } from './client/client.ts'
export type { Client, ClientResponse } from './client/types.ts'
// The Node adapter is deliberately not exported here: importing it pulls in
// `node:http`, and the core must stay runtime-agnostic. Import it from
// './adapter/node-server.ts' (in the real project it is a separate package).
