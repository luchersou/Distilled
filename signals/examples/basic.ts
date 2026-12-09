/**
 * A shopping cart, in Node, without a UI: run with `npm run example`.
 *
 * Every computed and effect logs when it runs, so you can watch the rules
 * at work: nothing runs until it is needed, nothing runs twice, and a
 * change stops spreading as soon as a result comes out equal. `graph()`
 * walks the internal linked lists to print who depends on whom.
 */
import { batch, computed, Computed, effect, Effect, signal, Signal } from '../src/core/index.ts'

const log = (message: string) => console.log(`  ${message}`)

// ── The state ───────────────────────────────────────────────────────────────
const items = signal([{ name: 'book', price: 30 }], { name: 'items' })
const couponPercent = signal(0, { name: 'coupon' })
const showDetails = signal(false, { name: 'showDetails' })

const subtotal = computed(
  () => {
    log('· subtotal computes')
    return items.value.reduce((sum, item) => sum + item.price, 0)
  },
  { name: 'subtotal' },
)
const total = computed(
  () => {
    log('· total computes')
    return subtotal.value * (1 - couponPercent.value / 100)
  },
  { name: 'total' },
)
const freeShipping = computed(
  () => {
    log('· freeShipping computes')
    return subtotal.value >= 50
  },
  { name: 'freeShipping' },
)

/** Prints each target's sources, in the order it read them. */
function graph(...targets: (Computed | Effect)[]) {
  for (const target of targets) {
    const sources: string[] = []
    for (let node = target._sources; node !== undefined; node = node._nextSource) sources.push(node._source.name ?? '?')
    console.log(`    ${(target.name ?? '?').padEnd(14)} reads ${sources.join(', ') || '(nothing)'}`)
  }
}
const listeners = (s: Signal) => {
  let n = 0
  for (let node = s._targets; node !== undefined; node = node._nextTarget) n++
  return n
}

// ── 1. Lazy: defining computeds runs nothing ────────────────────────────────
console.log('--- 1. computeds are lazy ---')
log('(three computeds defined, none has run)')
log(`total is ${total.value}`)
log(`reading it again: ${total.value} (cached, nothing ran)`)

// ── 2. Effects run now, and subscribe the graph ─────────────────────────────
console.log('\n--- 2. effects run at once and subscribe ---')
let receipt!: Effect
effect(
  function (this: Effect) {
    receipt = this
    log(`▶ receipt: total ${total.value}${showDetails.value ? ` (${items.value.map((i) => i.name).join(', ')})` : ''}`)
  },
  { name: 'receipt' },
)
let banner!: Effect
effect(
  function (this: Effect) {
    banner = this
    log(`▶ banner: ${freeShipping.value ? 'free shipping!' : 'add more for free shipping'}`)
  },
  { name: 'banner' },
)
graph(receipt, banner, total as Computed, freeShipping as Computed, subtotal as Computed)

// ── 3. A write pushes "maybe stale" marks, then effects pull ────────────────
console.log('\n--- 3. adding an item: each computed runs once, each effect once ---')
items.value = [...items.value, { name: 'lamp', price: 25 }]

console.log('\n--- 4. cut-off: freeShipping stays true, so the banner does not rerun ---')
items.value = [...items.value, { name: 'pen', price: 5 }]

console.log('\n--- 5. a coupon only touches what depends on it ---')
couponPercent.value = 10

// ── 6. Batches ──────────────────────────────────────────────────────────────
console.log('\n--- 6. two writes in a batch: effects run once, at the end ---')
batch(() => {
  couponPercent.value = 20
  items.value = items.value.slice(0, 1)
  log(`(inside the batch, total already reads ${total.value})`)
})

// ── 7. Dynamic dependencies ─────────────────────────────────────────────────
console.log('\n--- 7. the receipt starts reading items when details are shown ---')
showDetails.value = true
graph(receipt)
showDetails.value = false
graph(receipt)

// ── 8. Disposing unhooks the whole chain ────────────────────────────────────
console.log('\n--- 8. disposing the effects: the computeds stop listening upstream ---')
log(`items has ${listeners(items)} listener(s)`)
receipt.dispose()
banner.dispose()
log(`after dispose, items has ${listeners(items)} listener(s); writes now run nothing:`)
items.value = []
log(`(done; reading total now computes on demand: ${total.value})`)
