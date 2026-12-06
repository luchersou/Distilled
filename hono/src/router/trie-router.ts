/**
 * A router backed by a trie (prefix tree) of path segments.
 *
 *   /users            root ─ users ─┬─ :id ─ posts
 *   /users/:id                      └─ me
 *   /users/:id/posts
 *   /users/me
 *
 * Matching walks the tree one segment at a time, so its cost depends on the
 * depth of the path, not on how many routes the app has. That is the
 * advantage over LinearRouter, which tests every route.
 *
 * Its limit: a `*` wildcard is only supported as the *last* segment. A route
 * with a wildcard in the middle of the path throws UnsupportedPathError,
 * letting SmartRouter fall back to a router that can handle it.
 */
import { METHOD_ALL, splitPath, UnsupportedPathError, type Params, type RouteMatch, type Router } from './router.ts'

interface Entry<T> {
  readonly method: string
  readonly handler: T
  /** Registration order. Results must come back in this order (it is the middleware order). */
  readonly order: number
}

class Node<T> {
  /** Keyed by the raw segment: `'users'`, `':id'` or `'*'`. */
  readonly children = new Map<string, Node<T>>()
  readonly entries: Entry<T>[] = []
}

interface Found<T> {
  readonly entry: Entry<T>
  readonly params: Params
}

export class TrieRouter<T> implements Router<T> {
  readonly name = 'TrieRouter'
  readonly #root = new Node<T>()
  #order = 0

  add(method: string, path: string, handler: T): void {
    const segments = splitPath(path)
    const starIndex = segments.indexOf('*')
    if (starIndex !== -1 && starIndex !== segments.length - 1) {
      throw new UnsupportedPathError(`TrieRouter only supports '*' at the end of a path: ${path}`)
    }

    let node = this.#root
    for (const segment of segments) {
      let child = node.children.get(segment)
      if (!child) {
        child = new Node<T>()
        node.children.set(segment, child)
      }
      node = child
    }
    node.entries.push({ method, handler, order: this.#order++ })
  }

  match(method: string, path: string): RouteMatch<T>[] {
    const found: Found<T>[] = []
    this.#visit(this.#root, splitPath(path), 0, {}, method, found)

    // Several branches of the tree can match (a static segment *and* a param);
    // sorting restores the order in which the routes were registered.
    found.sort((a, b) => a.entry.order - b.entry.order)
    return found.map(({ entry, params }) => [entry.handler, params])
  }

  #visit(node: Node<T>, segments: string[], index: number, params: Params, method: string, found: Found<T>[]): void {
    // A trailing wildcard matches whatever is left, including nothing.
    const wildcard = node.children.get('*')
    if (wildcard) this.#collect(wildcard, params, method, found)

    if (index === segments.length) {
      this.#collect(node, params, method, found)
      return
    }

    const segment = segments[index]!
    const staticChild = node.children.get(segment)
    if (staticChild) this.#visit(staticChild, segments, index + 1, params, method, found)

    if (segment === '') return // a `:param` never matches an empty segment
    for (const [key, child] of node.children) {
      if (key.startsWith(':')) {
        // Each branch gets its own params object: branches must not see each other's captures.
        this.#visit(child, segments, index + 1, { ...params, [key.slice(1)]: segment }, method, found)
      }
    }
  }

  #collect(node: Node<T>, params: Params, method: string, found: Found<T>[]): void {
    for (const entry of node.entries) {
      if (entry.method === method || entry.method === METHOD_ALL) {
        found.push({ entry, params })
      }
    }
  }
}
