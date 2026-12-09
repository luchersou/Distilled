import { describe, expect, it, vi } from 'vitest'
import { action, batch, computed, Computed, createModel, effect, Effect, signal, Signal, untracked } from '../src/core/index.ts'

/** The names of what a computed or effect depends on, in list order. */
function sourcesOf(target: Computed | Effect): (string | undefined)[] {
  const names: (string | undefined)[] = []
  for (let node = target._sources; node !== undefined; node = node._nextSource) names.push(node._source.name)
  return names
}

/** How many targets listen to a signal. */
function targetCount(source: Signal): number {
  let count = 0
  for (let node = source._targets; node !== undefined; node = node._nextTarget) count++
  return count
}

describe('signal', () => {
  it('reads and writes a value', () => {
    const s = signal(1)
    s.value = 2
    expect(s.value).toBe(2)
    expect(s.peek()).toBe(2)
  })

  it('bumps the version only when the value changes (===)', () => {
    const s = signal(1)
    s.value = 1
    expect(s._version).toBe(0)
    s.value = 2
    expect(s._version).toBe(1)
    const obj = {}
    const o = signal(obj)
    o.value = obj
    expect(o._version).toBe(0)
  })

  it('converts like its value', () => {
    const s = signal(3)
    expect(`${s}`).toBe('3')
    expect(+s).toBe(3)
    expect(JSON.stringify({ s })).toBe('{"s":3}')
  })

  it('subscribes with a callback that runs now and on each change', () => {
    const s = signal('a')
    const seen: string[] = []
    const unsubscribe = s.subscribe((value) => seen.push(value))
    s.value = 'b'
    unsubscribe()
    s.value = 'c'
    expect(seen).toEqual(['a', 'b'])
  })

  it('calls watched and unwatched as the first subscriber comes and the last goes', () => {
    const log: string[] = []
    const s = signal(0, { watched: () => log.push('watched'), unwatched: () => log.push('unwatched') })
    const d1 = effect(() => void s.value)
    const d2 = effect(() => void s.value)
    d1()
    d2()
    expect(log).toEqual(['watched', 'unwatched'])
  })
})

describe('computed', () => {
  it('is lazy: nothing runs until it is read', () => {
    const fn = vi.fn(() => 1)
    const c = computed(fn)
    expect(fn).not.toHaveBeenCalled()
    expect(c.value).toBe(1)
    expect(fn).toHaveBeenCalledOnce()
  })

  it('caches: reading again without a change does not recompute', () => {
    const a = signal(1)
    const fn = vi.fn(() => a.value * 2)
    const c = computed(fn)
    c.value
    c.value
    expect(fn).toHaveBeenCalledOnce()
    a.value = 2
    expect(c.value).toBe(4)
    expect(fn).toHaveBeenCalledTimes(2)
  })

  it('skips the dependency check when no signal at all was written (globalVersion)', () => {
    const a = signal(1)
    const c = computed(() => a.value)
    c.value
    const refresh = vi.spyOn(a, '_refresh')
    c.value
    expect(refresh).not.toHaveBeenCalled()
  })

  it('recomputes in a diamond only once, and without glitches', () => {
    //     a
    //    / \
    //   b   c
    //    \ /
    //     d
    const a = signal(1)
    const b = computed(() => a.value + 1)
    const c = computed(() => a.value * 10)
    const dFn = vi.fn(() => `${b.value}/${c.value}`)
    const d = computed(dFn)
    const seen: string[] = []
    effect(() => void seen.push(d.value))
    a.value = 2
    expect(seen).toEqual(['2/10', '3/20']) // never a mix like '3/10'
    expect(dFn).toHaveBeenCalledTimes(2)
  })

  it('stops propagation when a computed lands on the same value', () => {
    const n = signal(2)
    const isEven = computed(() => n.value % 2 === 0)
    const downstream = vi.fn(() => (isEven.value ? 'even' : 'odd'))
    const label = computed(downstream)
    const runs = vi.fn()
    effect(() => runs(label.value))
    n.value = 4
    n.value = 6
    expect(downstream).toHaveBeenCalledOnce()
    expect(runs).toHaveBeenCalledOnce()
    n.value = 7
    expect(runs).toHaveBeenLastCalledWith('odd')
  })

  it('tracks dependencies dynamically, dropping the ones no longer read', () => {
    const flag = signal(true, { name: 'flag' })
    const a = signal('a', { name: 'a' })
    const b = signal('b', { name: 'b' })
    const c = computed(() => (flag.value ? a.value : b.value))
    const dispose = effect(() => void c.value)
    expect(sourcesOf(c as Computed)).toEqual(['flag', 'a'])
    expect(targetCount(a)).toBe(1)

    flag.value = false
    expect(sourcesOf(c as Computed)).toEqual(['flag', 'b'])
    expect(targetCount(a)).toBe(0)
    expect(targetCount(b)).toBe(1)

    const fn = vi.spyOn(c as Computed, '_refresh')
    a.value = 'A' // no longer a dependency: nothing reacts
    expect(fn).not.toHaveBeenCalled()
    dispose()
  })

  it('keeps sources in the order they were read, reusing edges', () => {
    const x = signal(1, { name: 'x' })
    const y = signal(1, { name: 'y' })
    const swap = signal(false)
    const c = computed(() => (swap.value ? y.value + x.value : x.value + y.value))
    c.value
    const firstEdge = (c as Computed)._sources!._nextSource
    swap.value = true
    c.value
    expect(sourcesOf(c as Computed)).toEqual([undefined, 'y', 'x'])
    // The edge to x moved to the tail; it was not recreated.
    expect((c as Computed)._sources!._nextSource!._nextSource).toBe(firstEdge)
  })

  it('subscribes to its sources only while someone listens to it', () => {
    const a = signal(1)
    const c = computed(() => a.value)
    c.value
    expect(targetCount(a)).toBe(0) // read, but unobserved: no edge in a's targets
    const dispose = effect(() => void c.value)
    expect(targetCount(a)).toBe(1)
    dispose()
    expect(targetCount(a)).toBe(0) // can be garbage collected with c
  })

  it('caches errors and rethrows them until an input changes', () => {
    const a = signal(0)
    const fn = vi.fn(() => {
      if (a.value === 0) throw new Error('zero')
      return 10 / a.value
    })
    const c = computed(fn)
    expect(() => c.value).toThrow('zero')
    expect(() => c.value).toThrow('zero')
    expect(fn).toHaveBeenCalledOnce()
    a.value = 2
    expect(c.value).toBe(5)
  })

  it('detects cycles', () => {
    const a: { c?: { value: number } } = {}
    const b = computed(() => a.c!.value + 1)
    a.c = computed(() => b.value + 1)
    expect(() => b.value).toThrow('Cycle detected')
  })

  it('cannot be written', () => {
    const c = computed(() => 1)
    expect(() => {
      ;(c as unknown as { value: number }).value = 2
    }).toThrow(TypeError)
  })

  it('peeks without subscribing the reader', () => {
    const a = signal(1)
    const c = computed(() => a.value * 2)
    const runs = vi.fn()
    effect(() => runs(c.peek()))
    a.value = 5
    expect(runs).toHaveBeenCalledOnce()
    expect(c.peek()).toBe(10)
  })
})

describe('effect', () => {
  it('runs now and after each change of what it read', () => {
    const a = signal(1)
    const seen: number[] = []
    const dispose = effect(() => void seen.push(a.value))
    a.value = 2
    dispose()
    a.value = 3
    expect(seen).toEqual([1, 2])
  })

  it('runs the cleanup before the next run and on dispose', () => {
    const a = signal(1)
    const log: string[] = []
    const dispose = effect(() => {
      const v = a.value
      log.push(`run ${v}`)
      return () => log.push(`cleanup ${v}`)
    })
    a.value = 2
    dispose()
    expect(log).toEqual(['run 1', 'cleanup 1', 'run 2', 'cleanup 2'])
  })

  it('works with `using`', () => {
    const a = signal(1)
    const seen: number[] = []
    {
      using _ = effect(() => void seen.push(a.value))
      a.value = 2
    }
    a.value = 3
    expect(seen).toEqual([1, 2])
  })

  it('can dispose itself from inside, through `this`', () => {
    const a = signal(0)
    const seen: number[] = []
    effect(function (this: Effect) {
      seen.push(a.value)
      if (a.value >= 2) this.dispose()
    })
    a.value = 1
    a.value = 2
    a.value = 3
    expect(seen).toEqual([0, 1, 2])
  })

  it('batches its own writes until it finishes', () => {
    const a = signal(0)
    const b = signal(0)
    const seen: string[] = []
    effect(() => void seen.push(`${a.value},${b.value}`))
    const trigger = signal(0)
    effect(() => {
      if (trigger.value === 0) return
      a.value = trigger.value
      b.value = trigger.value
    })
    trigger.value = 1
    expect(seen).toEqual(['0,0', '1,1'])
  })

  it('is not subscribed to what untracked reads', () => {
    const a = signal(1)
    const b = signal(1)
    const runs = vi.fn()
    effect(() => runs(a.value + untracked(() => b.value)))
    b.value = 2
    expect(runs).toHaveBeenCalledOnce()
    a.value = 2
    expect(runs).toHaveBeenLastCalledWith(4)
  })

  it('detects an effect that keeps triggering itself', () => {
    const a = signal(0)
    expect(() =>
      effect(() => {
        a.value = a.value + 1
      }),
    ).toThrow('Cycle detected')
  })

  it('runs the other effects when one throws, then rethrows the first error', () => {
    const a = signal(0)
    const seen: number[] = []
    effect(() => {
      if (a.value === 1) throw new Error('first')
    })
    effect(() => void seen.push(a.value))
    expect(() => (a.value = 1)).toThrow('first')
    expect(seen).toEqual([0, 1])
  })

  it('disposes itself when its first run throws', () => {
    const a = signal(0, { name: 'a' })
    expect(() =>
      effect(() => {
        void a.value
        throw new Error('boom')
      }),
    ).toThrow('boom')
    expect(targetCount(a)).toBe(0)
  })
})

describe('batch', () => {
  it('runs effects once, after the outermost batch', () => {
    const a = signal(1)
    const b = signal(1)
    const seen: number[] = []
    effect(() => void seen.push(a.value + b.value))
    batch(() => {
      a.value = 2
      batch(() => {
        b.value = 3
      })
      expect(seen).toEqual([2]) // nothing ran yet
    })
    expect(seen).toEqual([2, 5])
  })

  it('lets reads inside the batch see new values, computeds included', () => {
    const a = signal(1)
    const double = computed(() => a.value * 2)
    effect(() => void double.value)
    batch(() => {
      a.value = 5
      expect(double.value).toBe(10)
    })
  })

  it('returns the callback value', () => {
    expect(batch(() => 42)).toBe(42)
  })

  it('reruns nothing when a value is changed and changed back', () => {
    const a = signal(1)
    const runs = vi.fn()
    effect(() => runs(a.value))
    batch(() => {
      a.value = 2
      a.value = 1
    })
    expect(runs).toHaveBeenCalledOnce()
    expect(a._version).toBe(2) // versions only move forward
  })
})

describe('actions and models', () => {
  it('makes an action a batch that subscribes to nothing', () => {
    const a = signal(0)
    const b = signal(0)
    const seen: string[] = []
    effect(() => void seen.push(`${a.value}${b.value}`))
    const setBoth = action((value: number) => {
      a.value = value
      b.value = value
      return a.value + b.value
    })
    expect(setBoth(1)).toBe(2)
    expect(seen).toEqual(['00', '11'])
  })

  it('creates models whose methods are actions and whose effects die with them', () => {
    const log: number[] = []
    const Counter = createModel((start: number) => {
      const count = signal(start)
      const double = computed(() => count.value * 2)
      effect(() => void log.push(double.value))
      return {
        count,
        double,
        add(n: number) {
          count.value += n
          count.value += n // one batch: the effect sees the final value
        },
      }
    })
    const counter = new Counter(1)
    counter.add(1)
    expect(counter.count.value).toBe(3)
    counter[Symbol.dispose]()
    counter.add(1)
    expect(log).toEqual([2, 6])
  })

  it('owns the effects of nested models', () => {
    const tick = signal(0)
    const runs = vi.fn()
    const Child = createModel(() => {
      effect(() => runs(tick.value))
      return {}
    })
    const Parent = createModel(() => ({ child: new Child() }))
    const parent = new Parent()
    parent[Symbol.dispose]()
    tick.value = 1
    expect(runs).toHaveBeenCalledOnce()
  })

  it('disposes the effects already created when the factory throws', () => {
    const tick = signal(0)
    const runs = vi.fn()
    const Broken = createModel(() => {
      effect(() => runs(tick.value))
      throw new Error('broken')
    })
    expect(() => new Broken()).toThrow('broken')
    tick.value = 1
    expect(runs).toHaveBeenCalledOnce()
  })
})
