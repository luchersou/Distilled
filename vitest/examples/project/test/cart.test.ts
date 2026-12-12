import { beforeEach, describe, expect, it } from 'vitest'
import { Cart } from '../src/cart.ts'

describe('cart', () => {
  let cart: Cart
  beforeEach(() => {
    cart = new Cart()
    cart.add('apple', 50, 2)
    cart.add('bread', 300)
  })

  it('adds up the items', () => {
    expect(cart.total).toBe(400)
  })

  it('merges items with the same name', () => {
    cart.add('apple', 50)
    expect(cart.items).toEqual([
      { name: 'apple', price: 50, quantity: 3 },
      { name: 'bread', price: 300, quantity: 1 },
    ])
  })

  it('applies a discount', () => {
    cart.applyDiscount(10)
    expect(cart.total).toBe(360)
  })

  it('rejects a discount over 100%', () => {
    expect(() => cart.applyDiscount(150)).toThrow(RangeError)
  })

  it('prints a receipt', () => {
    expect(cart.receipt()).toMatchSnapshot()
  })

  it('keeps the items in order', () => {
    expect(cart.items.map((item) => item.name)).toMatchInlineSnapshot()
  })
})
