import { formatPrice } from './money.ts'

export interface Item {
  name: string
  price: number
  quantity: number
}

/** Prices are in cents. */
export class Cart {
  items: Item[] = []
  discount = 0

  add(name: string, price: number, quantity = 1): void {
    const existing = this.items.find((item) => item.name === name)
    if (existing) existing.quantity += quantity
    else this.items.push({ name, price, quantity })
  }

  applyDiscount(percent: number): void {
    if (percent < 0 || percent > 100) throw new RangeError(`Invalid discount: ${percent}%`)
    this.discount = percent
  }

  get total(): number {
    const subtotal = this.items.reduce((sum, item) => sum + item.price * item.quantity, 0)
    // A bug on purpose: the discount is a percentage, not cents. The example fixes it in watch mode.
    return subtotal - this.discount
  }

  receipt(): string {
    return this.items.map((item) => `${item.quantity} x ${item.name}: ${formatPrice(item.price * item.quantity)}`).join('\n')
  }
}
