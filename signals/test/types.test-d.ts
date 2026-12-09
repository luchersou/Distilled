import { describe, expectTypeOf, it } from 'vitest'
import { computed, createModel, effect, signal, type ReadonlySignal, type Signal } from '../src/core/index.ts'

describe('types', () => {
  it('infers signal types, and widens signal() to include undefined', () => {
    expectTypeOf(signal(1)).toEqualTypeOf<Signal<number>>()
    expectTypeOf(signal<string>()).toEqualTypeOf<Signal<string | undefined>>()
    expectTypeOf(signal<string>().value).toEqualTypeOf<string | undefined>()
  })

  it('makes computeds read-only', () => {
    const c = computed(() => 'x')
    expectTypeOf(c).toEqualTypeOf<ReadonlySignal<string>>()
    // @ts-expect-error: a computed has no setter
    c.value = 'y'
  })

  it('returns a dispose function that is also disposable', () => {
    const dispose = effect(() => {})
    expectTypeOf(dispose).toBeCallableWith()
    expectTypeOf(dispose[Symbol.dispose]).toEqualTypeOf<() => void>()
  })

  it('accepts only signals, actions and nested objects in a model', () => {
    const Ok = createModel(() => ({ count: signal(0), nested: { name: signal('') }, inc() {} }))
    expectTypeOf(new Ok().count).toEqualTypeOf<Signal<number>>()
    // @ts-expect-error: a plain number is not a signal or an action
    createModel(() => ({ count: 0 }))
  })
})
