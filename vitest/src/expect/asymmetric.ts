/**
 * Asymmetric matchers: values that stand for a rule.
 *
 *   expect(user).toEqual({ id: expect.any(Number), name: 'Ada' })
 *
 * `equals` recognizes them by the `$$typeof` brand and asks them, instead
 * of comparing: `asymmetricMatch(other)`. They work anywhere a value goes:
 * deep inside `toEqual`, in `toHaveBeenCalledWith`, in snapshots.
 */
import { display } from '../utils/display.ts'
import { equals, isObject, subsetEquality } from './jest-utils.ts'

export abstract class AsymmetricMatcher<T> {
  $$typeof = Symbol.for('jest.asymmetricMatcher')
  sample: T
  inverse: boolean

  constructor(sample: T, inverse = false) {
    this.sample = sample
    this.inverse = inverse
  }

  abstract asymmetricMatch(other: unknown): boolean
  abstract toString(): string
}

export class Anything extends AsymmetricMatcher<void> {
  constructor() {
    super(undefined)
  }
  asymmetricMatch(other: unknown) {
    return other !== null && other !== undefined
  }
  toString() {
    return 'Anything'
  }
}

export class Any extends AsymmetricMatcher<Function> {
  asymmetricMatch(other: unknown) {
    const primitives: [Function, string][] = [[String, 'string'], [Number, 'number'], [Boolean, 'boolean'], [BigInt, 'bigint'], [Symbol, 'symbol'], [Function, 'function']]
    for (const [ctor, type] of primitives) if (this.sample === ctor) return typeof other === type || other instanceof ctor
    if (this.sample === Object) return typeof other === 'object' && other !== null
    return other instanceof this.sample
  }
  toString() {
    return `Any<${this.sample.name}>`
  }
}

export class ObjectContaining extends AsymmetricMatcher<Record<string, unknown>> {
  asymmetricMatch(other: unknown) {
    const result = isObject(other) && Object.keys(this.sample).every((key) => key in other && equals(other[key], this.sample[key], [subsetEquality]))
    return this.inverse ? !result : result
  }
  toString() {
    return `Object${this.inverse ? 'Not' : ''}Containing`
  }
}

export class ArrayContaining extends AsymmetricMatcher<unknown[]> {
  asymmetricMatch(other: unknown) {
    const result = Array.isArray(other) && this.sample.every((item) => other.some((o) => equals(o, item)))
    return this.inverse ? !result : result
  }
  toString() {
    return `Array${this.inverse ? 'Not' : ''}Containing`
  }
}

export class StringContaining extends AsymmetricMatcher<string> {
  asymmetricMatch(other: unknown) {
    const result = typeof other === 'string' && other.includes(this.sample)
    return this.inverse ? !result : result
  }
  toString() {
    return `String${this.inverse ? 'Not' : ''}Containing ${display(this.sample)}`
  }
}

export class StringMatching extends AsymmetricMatcher<RegExp> {
  asymmetricMatch(other: unknown) {
    const result = typeof other === 'string' && this.sample.test(other)
    return this.inverse ? !result : result
  }
  toString() {
    return `String${this.inverse ? 'Not' : ''}Matching ${this.sample}`
  }
}

export class CloseTo extends AsymmetricMatcher<number> {
  precision: number
  constructor(sample: number, precision = 2, inverse = false) {
    super(sample, inverse)
    this.precision = precision
  }
  asymmetricMatch(other: unknown) {
    const result = typeof other === 'number' && Math.abs(this.sample - other) < 10 ** -this.precision / 2
    return this.inverse ? !result : result
  }
  toString() {
    return `Number${this.inverse ? 'Not' : ''}CloseTo ${this.sample} (${this.precision} digits)`
  }
}
