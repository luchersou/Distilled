import { expect, test } from 'vitest'
import { formatPrice } from '../src/money.ts'

test.each([
  [0, '$0.00'],
  [5, '$0.05'],
  [1999, '$19.99'],
])('formatPrice(%i) is %s', (cents, text) => {
  expect(formatPrice(cents)).toBe(text)
})
