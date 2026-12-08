/**
 * The recursive proxy behind both `createCaller` and the client.
 *
 *   client.post.byId.query(1)
 *          │     │     │    └─ apply: callback({ path: ['post', 'byId', 'query'], args: [1] })
 *          └─────┴─────┴─ get: each property access returns a new proxy with a longer path
 *
 * Nothing is precomputed from the router: the client never sees the router
 * at runtime, only its type. Any path can be built; the server is the one
 * that says "no such procedure".
 */
export function createRecursiveProxy<T>(callback: (opts: { path: readonly string[]; args: readonly unknown[] }) => unknown): T {
  return createInnerProxy(callback, []) as T
}

function createInnerProxy(callback: (opts: { path: readonly string[]; args: readonly unknown[] }) => unknown, path: readonly string[]): unknown {
  // The target is a function so that the proxy can be called.
  return new Proxy(() => {}, {
    get(_target, key) {
      // `await proxy` looks for `then`: answer "not a promise", or every
      // `await client.x` would hang trying to resolve a thenable.
      if (typeof key !== 'string' || key === 'then') return undefined
      return createInnerProxy(callback, [...path, key])
    },
    apply(_target, _thisArg, args) {
      return callback({ path, args })
    },
  })
}
