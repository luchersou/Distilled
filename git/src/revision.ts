/**
 * Revisions: turning what a user types into an object id.
 *
 *   HEAD, main, v1.0, refs/heads/main     a ref
 *   a1b2c3d                               an abbreviated id (at least 4 characters)
 *   main~2                                the first parent, twice ("grandparent")
 *   HEAD^, HEAD^2                         the first / second parent (of a merge)
 *   v1.0^{commit}                         peel an annotated tag down to its commit
 *
 * A name is looked up in a fixed order (`git help revisions`), which is why
 * a branch and a tag with the same name are ambiguous but still resolve.
 */
import type { ObjectId, ObjectStore } from './objects.ts'
import type { RefStore } from './refs.ts'

/** Where a short name is looked for, in order. `%s` is the name. */
const REF_RULES = ['%s', 'refs/%s', 'refs/tags/%s', 'refs/heads/%s', 'refs/remotes/%s', 'refs/remotes/%s/HEAD']

/** The full ref a short name refers to (`main` → `refs/heads/main`), if any. */
export function expandRef(refs: RefStore, name: string): string | undefined {
  return REF_RULES.map((rule) => rule.replace('%s', name)).find((ref) => refs.exists(ref) && refs.resolve(ref))
}

export function resolveRevision(store: ObjectStore, refs: RefStore, revision: string): ObjectId {
  const match = /^(.*?)((?:[~^]\d*|\^\{\w*\})*)$/.exec(revision)
  const [, name = '', suffixes = ''] = match ?? []
  let oid = resolveName(store, refs, name)
  if (!oid) throw new Error(`unknown revision: ${revision}`)

  for (const [, peel, op, digits] of suffixes.matchAll(/\^\{(\w*)\}|([~^])(\d*)/g)) {
    if (peel !== undefined) {
      oid = peelTo(store, oid, peel || 'commit')
      continue
    }
    const count = digits === '' || digits === undefined ? 1 : Number(digits)
    oid = peelTo(store, oid, 'commit')
    if (op === '~') {
      for (let i = 0; i < count; i++) oid = parentOf(store, oid, 0, revision)
    } else if (count > 0) {
      oid = parentOf(store, oid, count - 1, revision) // ^0 is the commit itself
    }
  }
  return oid
}

function resolveName(store: ObjectStore, refs: RefStore, name: string): ObjectId | undefined {
  if (name === '@') name = 'HEAD'
  const ref = expandRef(refs, name)
  if (ref) return refs.resolve(ref)
  if (/^[0-9a-f]{40}$/.test(name) && store.has(name)) return name
  if (/^[0-9a-f]{4,39}$/.test(name)) {
    const candidates = store.findByPrefix(name)
    if (candidates.length > 1) throw new Error(`short object id ${name} is ambiguous`)
    return candidates[0]
  }
  return undefined
}

function parentOf(store: ObjectStore, oid: ObjectId, index: number, revision: string): ObjectId {
  const parent = store.readAs(oid, 'commit').parents[index]
  if (!parent) throw new Error(`unknown revision: ${revision} (no such parent)`)
  return parent
}

/** Follows annotated tags (and commits → trees) until reaching the wanted type. */
export function peelTo(store: ObjectStore, oid: ObjectId, type: string): ObjectId {
  for (;;) {
    const object = store.read(oid)
    if (object.type === type) return oid
    if (object.type === 'tag') oid = object.object
    else if (object.type === 'commit' && type === 'tree') oid = object.tree
    else throw new Error(`${oid} is a ${object.type}, not a ${type}`)
  }
}
