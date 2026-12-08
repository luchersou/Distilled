/**
 * A minimal observable: what links pass to each other.
 *
 * A promise settles once; an observable can emit many values, then complete
 * or fail, and can be cancelled. Links need all three: a subscription emits
 * many events, and unsubscribing must reach the link that holds the
 * connection, so it can close it. A query is just an observable that emits
 * once.
 *
 *   observable((observer) => {            subscribe ─► runs this function
 *     observer.next(value)                            emits, any number of times
 *     observer.complete()                             or observer.error(err), once
 *     return () => cleanup()              unsubscribe ─► runs the cleanup
 *   })
 *
 * The original lives in `@trpc/server/observable`, shared by both packages,
 * with more operators (`share`, `map`, `tap`) and conversions to and from
 * async iterables.
 */

export interface Observer<TValue, TError> {
  next: (value: TValue) => void
  error: (err: TError) => void
  complete: () => void
}

export interface Unsubscribable {
  unsubscribe(): void
}

export interface Observable<TValue, TError> {
  subscribe(observer: Partial<Observer<TValue, TError>>): Unsubscribable
}

export type TeardownLogic = (() => void) | Unsubscribable | void

export function observable<TValue, TError = unknown>(
  subscribe: (observer: Observer<TValue, TError>) => TeardownLogic,
): Observable<TValue, TError> {
  return {
    subscribe(observer) {
      // Once closed (error, complete or unsubscribe), nothing gets through,
      // and the teardown runs exactly once.
      let closed = false
      let teardown: TeardownLogic = undefined
      let teardownPending = false

      const runTeardown = () => {
        if (teardown === undefined) {
          teardownPending = true
          return
        }
        if (typeof teardown === 'function') teardown()
        else teardown?.unsubscribe()
        teardown = undefined
      }
      const close = () => {
        if (closed) return
        closed = true
        runTeardown()
      }

      teardown = subscribe({
        next: (value) => {
          if (!closed) observer.next?.(value)
        },
        error: (err) => {
          if (closed) return
          closed = true
          observer.error?.(err)
          runTeardown()
        },
        complete: () => {
          if (closed) return
          closed = true
          observer.complete?.()
          runTeardown()
        },
      })
      // The source finished synchronously, before its teardown existed.
      if (teardownPending) runTeardown()
      return { unsubscribe: close }
    },
  }
}

/** Resolves with the first value and unsubscribes; rejects on error, or on completion without a value. */
export function observableToPromise<TValue>(source: Observable<TValue, unknown>): Promise<TValue> {
  return new Promise((resolve, reject) => {
    let settled = false
    let subscription: Unsubscribable | null = null
    const done = () => {
      settled = true
      subscription?.unsubscribe()
    }
    subscription = source.subscribe({
      next(value) {
        done()
        resolve(value)
      },
      error(err) {
        done()
        reject(err)
      },
      complete() {
        done()
        reject(new Error('The observable completed without a value'))
      },
    })
    if (settled) subscription.unsubscribe()
  })
}
