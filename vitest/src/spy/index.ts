/**
 * Spies: functions that remember how they were called (Vitest's @vitest/spy,
 * built on tinyspy).
 *
 *   const save = vi.fn((user) => user.id)
 *   save({ id: 1 })
 *   save.mock.calls     // [[{ id: 1 }]]
 *   save.mock.results   // [{ type: 'return', value: 1 }]
 *
 * A spy is a real function wrapping an implementation that can be swapped
 * (`mockImplementation`, `mockReturnValueOnce`...) while the history stays.
 * `vi.spyOn(object, 'method')` puts a spy in place of an existing method,
 * calling through to it, and `mockRestore()` puts the original back.
 */
type Procedure = (...args: any[]) => any

export interface MockResult {
  type: 'return' | 'throw' | 'incomplete'
  value: unknown
}

export interface MockSettledResult {
  type: 'fulfilled' | 'rejected' | 'incomplete'
  value: unknown
}

export interface MockContext<T extends Procedure> {
  calls: Parameters<T>[]
  results: MockResult[]
  /** For calls that returned a promise: how it settled. */
  settledResults: MockSettledResult[]
  instances: unknown[]
  contexts: unknown[]
  /** A global counter: which of all the spies was called first. */
  invocationCallOrder: number[]
  readonly lastCall: Parameters<T> | undefined
}

export interface Mock<T extends Procedure = Procedure> {
  (...args: Parameters<T>): ReturnType<T>
  new (...args: Parameters<T>): ReturnType<T>
  _isMockFunction: true
  mock: MockContext<T>
  getMockName(): string
  mockName(name: string): this
  getMockImplementation(): T | undefined
  mockImplementation(fn: T): this
  mockImplementationOnce(fn: T): this
  withImplementation(fn: T, callback: () => unknown): unknown
  mockReturnValue(value: ReturnType<T>): this
  mockReturnValueOnce(value: ReturnType<T>): this
  mockResolvedValue(value: Awaited<ReturnType<T>>): this
  mockResolvedValueOnce(value: Awaited<ReturnType<T>>): this
  mockRejectedValue(error: unknown): this
  mockRejectedValueOnce(error: unknown): this
  mockClear(): this
  mockReset(): this
  mockRestore(): void
}

/** Every spy created, for `vi.clearAllMocks()` and friends. */
export const mocks = new Set<Mock>()
let callOrder = 0

export function isMockFunction(value: unknown): value is Mock {
  return typeof value === 'function' && (value as any)._isMockFunction === true
}

function createState<T extends Procedure>(): MockContext<T> {
  return {
    calls: [],
    results: [],
    settledResults: [],
    instances: [],
    contexts: [],
    invocationCallOrder: [],
    get lastCall() {
      return this.calls.at(-1)
    },
  }
}

function createMock<T extends Procedure>(original: T | undefined, name: string, restore?: () => void): Mock<T> {
  let implementation = original
  let onceImplementations: T[] = []
  let mockName = name
  let state = createState<T>()

  const mock = function (this: unknown, ...args: Parameters<T>) {
    state.calls.push(args)
    state.contexts.push(this)
    state.invocationCallOrder.push(++callOrder)
    const result: MockResult = { type: 'incomplete', value: undefined }
    state.results.push(result)
    const impl = onceImplementations.shift() ?? implementation
    try {
      const value = impl ? (new.target ? Reflect.construct(impl, args, new.target) : impl.apply(this, args)) : undefined
      if (new.target) state.instances.push(value ?? this)
      result.type = 'return'
      result.value = value
      if (value instanceof Promise) {
        const settled: MockSettledResult = { type: 'incomplete', value: undefined }
        state.settledResults.push(settled)
        value.then(
          (v) => Object.assign(settled, { type: 'fulfilled', value: v }),
          (e) => Object.assign(settled, { type: 'rejected', value: e }),
        )
      }
      return value
    } catch (error) {
      result.type = 'throw'
      result.value = error
      throw error
    }
  } as unknown as Mock<T>

  const methods: Partial<Mock<T>> = {
    _isMockFunction: true,
    get mock() {
      return state
    },
    getMockName: () => mockName,
    mockName(n) {
      mockName = n
      return mock
    },
    getMockImplementation: () => implementation,
    mockImplementation(fn) {
      implementation = fn
      return mock
    },
    mockImplementationOnce(fn) {
      onceImplementations.push(fn)
      return mock
    },
    withImplementation(fn, callback) {
      const previous = implementation
      implementation = fn
      const reset = () => void (implementation = previous)
      const result = callback()
      if (result instanceof Promise) return result.finally(reset)
      reset()
      return result
    },
    mockReturnValue: (value) => mock.mockImplementation((() => value) as T),
    mockReturnValueOnce: (value) => mock.mockImplementationOnce((() => value) as T),
    mockResolvedValue: (value) => mock.mockImplementation((() => Promise.resolve(value)) as T),
    mockResolvedValueOnce: (value) => mock.mockImplementationOnce((() => Promise.resolve(value)) as T),
    mockRejectedValue: (error) => mock.mockImplementation((() => Promise.reject(error)) as T),
    mockRejectedValueOnce: (error) => mock.mockImplementationOnce((() => Promise.reject(error)) as T),
    /** Forgets the calls; keeps the implementation. */
    mockClear() {
      state = createState<T>()
      return mock
    },
    /** Forgets the calls and the implementations set since: back to the one it was created with. */
    mockReset() {
      mock.mockClear()
      implementation = original
      onceImplementations = []
      return mock
    },
    /** Like mockReset, and a spy made by `spyOn` gives the object its original back. */
    mockRestore() {
      mock.mockReset()
      restore?.()
    },
  }
  Object.defineProperties(mock, Object.getOwnPropertyDescriptors(methods))
  mocks.add(mock as unknown as Mock)
  return mock
}

export function fn<T extends Procedure = Procedure>(implementation?: T): Mock<T> {
  return createMock(implementation, 'vi.fn()')
}

function getDescriptor(obj: object, key: PropertyKey): PropertyDescriptor | undefined {
  for (let o: object | null = obj; o; o = Object.getPrototypeOf(o)) {
    const descriptor = Object.getOwnPropertyDescriptor(o, key)
    if (descriptor) return descriptor
  }
  return undefined
}

/** Replaces `obj[key]` (or its getter or setter) by a spy that calls the original. */
export function spyOn<T extends object, K extends keyof T>(obj: T, key: K, accessType?: 'get' | 'set'): Mock<any> {
  const descriptor = getDescriptor(obj, key)
  if (!descriptor) throw new TypeError(`${String(key)} does not exist`)
  const current = accessType ? descriptor[accessType] : descriptor.value
  if (isMockFunction(current)) return current
  if (!accessType && typeof current !== 'function') throw new TypeError(`${String(key)} is not a function`)
  const own = Object.getOwnPropertyDescriptor(obj, key)
  const restore = () => (own ? Object.defineProperty(obj, key, own) : delete obj[key])
  const spy = createMock(current, String(key), restore)
  Object.defineProperty(obj, key, accessType ? { ...descriptor, [accessType]: spy } : { ...descriptor, value: spy })
  return spy
}
