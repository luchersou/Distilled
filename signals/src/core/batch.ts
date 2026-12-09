/**
 * Batching: notifications go out at once, effects run at the end.
 *
 *   a.value = 1  ─► startBatch ─► notify targets (mark, queue effects) ─► endBatch ─► run queued effects
 *
 * Every write is its own small batch, so even without `batch()` an effect
 * runs after the whole graph has been marked, never halfway through. This
 * is the "push" half of push-pull: a write only *marks* (OUTDATED, NOTIFIED)
 * and queues effects. Values are pulled later, when something reads them.
 *
 * `batch(fn)` widens the window: effects run once, after `fn`, however many
 * signals `fn` wrote. Inside, reads see the new values right away (a
 * computed read in the batch recomputes on demand).
 */
import { DISPOSED, NOTIFIED, needsToRecompute } from './graph.ts'
import type { Effect } from './effect.ts'
import type { Signal } from './signal.ts'

export const batchState = {
  depth: 0,
  /** Rounds of effects in this flush. Effects that keep writing would loop forever. */
  iteration: 0,
  /** Queued effects, as a singly-linked list through `_nextBatchedEffect`. */
  batchedEffect: undefined as Effect | undefined,
}

export function startBatch(): void {
  batchState.depth++
}

export function endBatch(): void {
  if (batchState.depth > 1) {
    batchState.depth--
    return
  }

  let error: unknown
  let hasError = false
  reconcileBatchSnapshots()

  // Effects may write signals and queue more effects: loop until quiet.
  while (batchState.batchedEffect !== undefined) {
    let effect: Effect | undefined = batchState.batchedEffect
    batchState.batchedEffect = undefined
    batchState.iteration++

    while (effect !== undefined) {
      const next: Effect | undefined = effect._nextBatchedEffect
      effect._nextBatchedEffect = undefined
      effect._flags &= ~NOTIFIED
      // Notified is not changed: a computed in between may have recomputed
      // to the same value. Pull to find out before running anything.
      if (!(effect._flags & DISPOSED) && needsToRecompute(effect)) {
        try {
          effect._callback()
        } catch (err) {
          // One failing effect does not stop the others; the first error is rethrown.
          if (!hasError) {
            error = err
            hasError = true
          }
        }
      }
      effect = next
    }
  }
  batchState.iteration = 0
  batchState.depth--
  if (hasError) throw error
}

/** Combines several writes into one update. Batches nest; the outermost one flushes. */
export function batch<T>(fn: () => T): T {
  if (batchState.depth > 0) return fn()
  currentSnapshotVersion = ++snapshotVersion
  startBatch()
  try {
    return fn()
  } finally {
    endBatch()
  }
}

// ── A value changed and changed back inside a batch ─────────────────────────
//
//   batch(() => { a.value = 2; a.value = 1 })   // a was 1 before
//
// The version moved on (versions never go back: a computed may have seen the
// intermediate one), so effects would rerun for nothing. Instead, remember
// each signal's value and version before its first write in the batch; at
// the end, if the value is back, fast-forward the edges that saw the old
// version, and the effects find no change.

interface BatchSnapshot {
  source: Signal
  value: unknown
  version: number
  next: BatchSnapshot | undefined
}

let snapshotVersion = 0
let currentSnapshotVersion = 0
let snapshots: BatchSnapshot | undefined

export function recordBatchSnapshot(source: Signal): void {
  // Only writes made by the batch callback, not by effects while flushing.
  if (batchState.depth === 0 || batchState.iteration !== 0) return
  if (source._batchSnapshotVersion !== currentSnapshotVersion) {
    source._batchSnapshotVersion = currentSnapshotVersion
    snapshots = { source, value: source._value, version: source._version, next: snapshots }
  }
}

function reconcileBatchSnapshots(): void {
  let snapshot = snapshots
  snapshots = undefined
  for (; snapshot !== undefined; snapshot = snapshot.next) {
    const { source } = snapshot
    if (source._value !== snapshot.value) continue
    for (let node = source._targets; node !== undefined; node = node._nextTarget) {
      if (node._version === snapshot.version) node._version = source._version
    }
  }
}
