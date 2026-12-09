/**
 * The dependency graph: who reads whom.
 *
 * Every edge between a source (a signal or computed that is read) and a
 * target (a computed or effect that reads it) is one `Node`, and that node
 * sits in two doubly-linked lists at once:
 *
 *            target._sources: what the target read, in the order it read it
 *            ───────────────────────────────────────────────────────────────►
 *   effect E    [E←a]  ◄──►  [E←b]  ◄──►  [E←c]
 *                 ▲            ▲
 *   signal a ─────┘            │           source._targets: who to notify
 *   signal b ──────────────────┘           when the source changes (vertical)
 *
 * Linked lists, not arrays or sets: adding, moving and removing an edge is
 * O(1) and allocates nothing when the edge already exists, which is the
 * common case, because a computed usually reads the same things every time.
 *
 * Each node also remembers the source's `_version` the target last saw.
 * A version is a counter bumped on every change, so "did my input change?"
 * is an integer comparison, and nobody has to keep old values around.
 */
import type { Computed } from './computed.ts'
import type { Effect } from './effect.ts'
import type { Signal } from './signal.ts'

// Flags of computeds and effects, packed in one number.
export const RUNNING = 1 << 0 //   being evaluated now (reading it again is a cycle)
export const NOTIFIED = 1 << 1 //  already told that a dependency changed in this batch
export const OUTDATED = 1 << 2 //  a dependency changed; the value may be stale
export const DISPOSED = 1 << 3 //  effect: stopped
export const HAS_ERROR = 1 << 4 // computed: the last evaluation threw; `_value` holds the error
export const TRACKING = 1 << 5 //  subscribed to its sources (effects always; computeds while someone listens)

export type Target = Computed | Effect

export interface Node {
  _source: Signal
  _prevSource: Node | undefined
  _nextSource: Node | undefined

  _target: Target
  _prevTarget: Node | undefined
  _nextTarget: Node | undefined

  /** The source version the target last saw. -1 marks a node not (yet) used in the current run. */
  _version: number

  /**
   * While a target runs, `source._node` points at this node, so a second read
   * of the same source finds its edge in O(1). Targets nest (a computed read
   * inside an effect), so the previous value is saved here and put back.
   */
  _rollbackNode: Node | undefined
}

/**
 * Module-wide state. The original keeps these as top-level `let`s in one
 * file; the model is split into files, so they live in one shared object.
 */
export const runtime = {
  /** The computed or effect being evaluated: reads register as its dependencies. */
  evalContext: undefined as Target | undefined,
  /** Bumped on every signal write: a computed that saw this number has nothing to check. */
  globalVersion: 0,
  /** Effects created while a `createModel` factory runs, so the model can dispose them. */
  capturedEffects: undefined as Effect[] | undefined,
}

/**
 * Called on every read of `.value`. If something is being evaluated, make
 * sure there is an edge from it to `signal`, and return that edge so the
 * caller can store the version it saw.
 */
export function addDependency(signal: Signal): Node | undefined {
  const target = runtime.evalContext
  if (target === undefined) return undefined

  let node = signal._node
  if (node === undefined || node._target !== target) {
    // A new dependency: append an edge at the tail of the target's list.
    node = {
      _version: 0,
      _source: signal,
      _prevSource: target._sources,
      _nextSource: undefined,
      _target: target,
      _prevTarget: undefined,
      _nextTarget: undefined,
      _rollbackNode: node,
    }
    if (target._sources !== undefined) target._sources._nextSource = node
    target._sources = node
    signal._node = node
    // Only targets that are themselves observed listen to their sources.
    if (target._flags & TRACKING) signal._subscribe(node)
    return node
  }

  if (node._version === -1) {
    // A dependency from the previous run, read again: reuse its edge, and
    // move it to the tail so the list stays in the order of this run's reads.
    node._version = 0
    if (node._nextSource !== undefined) {
      node._nextSource._prevSource = node._prevSource
      if (node._prevSource !== undefined) node._prevSource._nextSource = node._nextSource
      node._prevSource = target._sources
      node._nextSource = undefined
      target._sources!._nextSource = node
      target._sources = node
    }
    return node
  }

  // Read twice in the same run: the edge is already in place.
  return undefined
}

/**
 * Before a target runs: mark every existing edge as "not used yet" (-1) and
 * point `target._sources` at the tail, where `addDependency` appends.
 */
export function prepareSources(target: Target): void {
  for (let node = target._sources; node !== undefined; node = node._nextSource) {
    const rollbackNode = node._source._node
    if (rollbackNode !== undefined) node._rollbackNode = rollbackNode
    node._source._node = node
    node._version = -1
    if (node._nextSource === undefined) {
      target._sources = node
      break
    }
  }
}

/**
 * After a target ran: walk back from the tail. Edges still at -1 were not
 * read this time, so unsubscribe and unlink them. A computed that reads `a`
 * only `if (flag.value)` stops listening to `a` once the flag is off.
 */
export function cleanupSources(target: Target): void {
  let node = target._sources
  let head: Node | undefined
  while (node !== undefined) {
    const prev = node._prevSource
    if (node._version === -1) {
      node._source._unsubscribe(node)
      if (prev !== undefined) prev._nextSource = node._nextSource
      if (node._nextSource !== undefined) node._nextSource._prevSource = prev
    } else {
      head = node
    }
    node._source._node = node._rollbackNode
    node._rollbackNode = undefined
    node = prev
  }
  target._sources = head
}

/**
 * Did any input really change? Walk the sources in the order they were
 * read and compare versions. A computed source is refreshed first (it may
 * recompute and land on the same value, keeping its version): that is what
 * stops a change from propagating past a computed whose result is equal.
 * The first changed source is enough; later ones are not even refreshed.
 */
export function needsToRecompute(target: Target): boolean {
  for (let node = target._sources; node !== undefined; node = node._nextSource) {
    if (
      node._source._version !== node._version ||
      !node._source._refresh() || // false: refresh was blocked (a cycle)
      node._source._version !== node._version
    ) {
      return true
    }
  }
  return false
}

/** Runs `fn` with reads that subscribe to nothing. */
export function untracked<T>(fn: () => T): T {
  const prevContext = runtime.evalContext
  const prevCaptured = runtime.capturedEffects
  runtime.evalContext = undefined
  runtime.capturedEffects = undefined
  try {
    return fn()
  } finally {
    runtime.evalContext = prevContext
    runtime.capturedEffects = prevCaptured
  }
}
