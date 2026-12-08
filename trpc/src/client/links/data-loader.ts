/**
 * The batching engine behind `httpBatchLink`, in the style of Facebook's
 * DataLoader.
 *
 *   load(a) ─┐
 *   load(b) ─┼─ same tick: queued ─► setTimeout(0) ─► dispatch: fetch([a, b, c]) ─► resolve each
 *   load(c) ─┘
 *
 * Calls made in the same tick of the event loop (a page rendering ten
 * components that each run a query) leave in one request. `validate` says
 * whether a group may grow by one more item, so a batch can be split when
 * it gets too big (too many items, or a URL too long for a GET).
 */

interface BatchItem<TKey, TValue> {
  key: TKey
  aborted: boolean
  resolve: (value: TValue) => void
  reject: (error: unknown) => void
}

export interface BatchLoader<TKey, TValue> {
  validate: (keys: TKey[]) => boolean
  fetch: (keys: TKey[], signal: AbortSignal) => Promise<TValue[]>
}

export function dataLoader<TKey, TValue>(batchLoader: BatchLoader<TKey, TValue>) {
  let pending: BatchItem<TKey, TValue>[] | null = null
  let timer: ReturnType<typeof setTimeout> | null = null
  // Which in-flight batch an item went out in, so cancelling can abort it.
  const itemBatch = new WeakMap<BatchItem<TKey, TValue>, { items: BatchItem<TKey, TValue>[]; abort: AbortController }>()

  function groupItems(items: BatchItem<TKey, TValue>[]): BatchItem<TKey, TValue>[][] {
    const groups: BatchItem<TKey, TValue>[][] = [[]]
    for (const item of items) {
      if (item.aborted) {
        item.reject(new Error('Aborted'))
        continue
      }
      const last = groups[groups.length - 1]!
      if (batchLoader.validate([...last, item].map((it) => it.key))) {
        last.push(item)
      } else if (last.length === 0) {
        item.reject(new Error('Input is too big for a single dispatch'))
      } else {
        groups.push([item])
      }
    }
    return groups.filter((group) => group.length > 0)
  }

  function dispatch() {
    const groups = groupItems(pending ?? [])
    pending = null
    timer = null
    for (const items of groups) {
      // The request is aborted only when every operation in it is.
      const abort = new AbortController()
      const batch = { items, abort }
      for (const item of items) itemBatch.set(item, batch)
      batchLoader
        .fetch(
          items.map((item) => item.key),
          abort.signal,
        )
        .then((values) => {
          items.forEach((item, index) => {
            const value = values[index]
            if (value === undefined) item.reject(new Error('Missing result'))
            else item.resolve(value)
          })
        })
        .catch((cause) => items.forEach((item) => item.reject(cause)))
    }
  }

  function load(key: TKey): { promise: Promise<TValue>; cancel: () => void } {
    let item!: BatchItem<TKey, TValue>
    const promise = new Promise<TValue>((resolve, reject) => {
      item = { key, aborted: false, resolve, reject }
    })
    ;(pending ??= []).push(item)
    timer ??= setTimeout(dispatch)
    return {
      promise,
      cancel() {
        item.aborted = true
        const batch = itemBatch.get(item)
        if (batch?.items.every((it) => it.aborted)) batch.abort.abort()
      },
    }
  }

  return { load }
}
