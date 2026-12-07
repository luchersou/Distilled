/**
 * Bridges from actors to promises: wait for a condition, or for the end.
 */
import type { AnyActorRef, SnapshotFrom, AnyActorLogic } from './types.ts'
import type { Actor } from './actor.ts'

/** Resolves with the first snapshot (the current one included) that satisfies `predicate`. */
export function waitFor<TLogic extends AnyActorLogic>(
  actor: Actor<TLogic>,
  predicate: (snapshot: SnapshotFrom<TLogic>) => boolean,
  options: { timeout?: number } = {},
): Promise<SnapshotFrom<TLogic>> {
  const timeout = options.timeout ?? Infinity
  return new Promise((resolve, reject) => {
    if (predicate(actor.getSnapshot())) return resolve(actor.getSnapshot())
    let timer: ReturnType<typeof setTimeout> | undefined
    const subscription = actor.subscribe({
      next: (snapshot) => {
        if (!predicate(snapshot)) return
        clearTimeout(timer)
        subscription.unsubscribe()
        resolve(snapshot)
      },
      error: (error) => {
        clearTimeout(timer)
        reject(error)
      },
      complete: () => {
        clearTimeout(timer)
        reject(new Error('Actor terminated without satisfying predicate'))
      },
    })
    if (Number.isFinite(timeout)) {
      timer = setTimeout(() => {
        subscription.unsubscribe()
        reject(new Error(`Timeout of ${timeout} ms exceeded`))
      }, timeout)
    }
  })
}

/** Resolves with the actor's output when it is done; rejects if it fails. */
export function toPromise<TActor extends AnyActorRef>(actor: TActor): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const snapshot = actor.getSnapshot()
    if (snapshot.status === 'done') return resolve(snapshot.output)
    if (snapshot.status === 'error') return reject(snapshot.error)
    actor.subscribe({
      complete: () => resolve(actor.getSnapshot().output),
      error: reject,
    })
  })
}
