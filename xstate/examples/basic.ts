/**
 * Four small machines, run in Node: `npm run example`.
 * Each part prints what happens, in the order it happens.
 */
import { assign, createActor, createMachine, fromPromise, initialTransition, setup, transition } from '../src/index.ts'

const show = (value: unknown) => JSON.stringify(value)

// ── 1. A checkout: nested states, guards, and the exit → actions → entry order ──
console.log('--- 1. checkout ---')
const checkout = setup({
  types: {} as {
    context: { items: number; paid: boolean }
    events: { type: 'ADD_ITEM' } | { type: 'CHECKOUT' } | { type: 'PAY' } | { type: 'BACK' }
  },
  actions: { say: (_, params: { text: string }) => console.log(`   ${params.text}`) },
  guards: { hasItems: ({ context }) => context.items > 0 },
}).createMachine({
  id: 'checkout',
  initial: 'cart',
  context: { items: 0, paid: false },
  states: {
    cart: {
      exit: { type: 'say', params: { text: 'exit cart' } },
      on: {
        ADD_ITEM: { actions: assign({ items: ({ context }) => context.items + 1 }) },
        CHECKOUT: { target: 'payment', guard: 'hasItems', actions: { type: 'say', params: { text: 'transition actions' } } },
      },
    },
    payment: {
      entry: { type: 'say', params: { text: 'enter payment' } },
      initial: 'card',
      states: {
        card: { entry: { type: 'say', params: { text: 'enter payment.card' } }, on: { PAY: '#checkout.done' } },
      },
      on: { BACK: 'cart' },
    },
    done: { type: 'final', entry: assign({ paid: true }) },
  },
  output: ({ context }) => `paid for ${context.items} item(s)`,
})

const shop = createActor(checkout)
shop.subscribe((snapshot) => console.log(`state ${show(snapshot.value)}  context ${show(snapshot.context)}`))
shop.start()
shop.send({ type: 'CHECKOUT' }) // guard fails: the cart is empty
console.log(`can CHECKOUT? ${shop.getSnapshot().can({ type: 'CHECKOUT' })}`)
shop.send({ type: 'ADD_ITEM' })
shop.send({ type: 'ADD_ITEM' })
shop.send({ type: 'CHECKOUT' })
shop.send({ type: 'PAY' })
console.log(`status ${shop.getSnapshot().status}, output: ${shop.getSnapshot().output}\n`)

// ── 2. Fetch with retries: invoke a promise, wait with `after`, try again ──
console.log('--- 2. fetch with retries ---')
let calls = 0
const fetcher = createMachine({
  initial: 'loading',
  context: { attempts: 0, data: undefined as string | undefined },
  states: {
    loading: {
      entry: assign({ attempts: ({ context }) => context.attempts + 1 }),
      invoke: {
        src: fromPromise(async () => {
          calls++
          if (calls < 3) throw new Error(`HTTP 503 (call ${calls})`)
          return 'the data'
        }),
        onDone: { target: 'success', actions: assign({ data: ({ event }) => event.output }) },
        onError: [
          { target: 'waiting', guard: ({ context }) => context.attempts < 3, actions: ({ event }) => console.log(`   failed: ${(event.error as Error).message}`) },
          { target: 'failure' },
        ],
      },
    },
    waiting: { after: { 100: 'loading' } }, // a delayed transition: back off, then retry
    success: { type: 'final' },
    failure: { type: 'final' },
  },
  output: ({ context }) => context.data,
})
const fetchActor = createActor(fetcher)
fetchActor.subscribe((s) => console.log(`state ${show(s.value)}  attempts ${s.context.attempts}`))
fetchActor.start()
await new Promise<void>((resolve) => fetchActor.subscribe({ complete: resolve }))
console.log(`output: ${fetchActor.getSnapshot().output}\n`)

// ── 3. A player: parallel regions and deep history ──
console.log('--- 3. player ---')
const player = createMachine({
  id: 'player',
  initial: 'off',
  states: {
    off: { on: { POWER: 'on.history' } },
    on: {
      type: 'parallel',
      on: { POWER: 'off' },
      states: {
        playback: { initial: 'paused', states: { paused: { on: { PLAY: 'playing' } }, playing: { on: { PAUSE: 'paused' } } } },
        volume: { initial: 'normal', states: { normal: { on: { MUTE: 'muted' } }, muted: { on: { UNMUTE: 'normal' } } } },
        history: { type: 'history', history: 'deep' },
      },
    },
  },
})
const radio = createActor(player).start()
for (const type of ['POWER', 'PLAY', 'MUTE', 'POWER', 'POWER'] as const) {
  radio.send({ type })
  console.log(`${type.padEnd(6)} → ${show(radio.getSnapshot().value)}`)
}
console.log('(the second POWER brought back both regions as they were)\n')

// ── 4. The pure API: compute the next state, run nothing ──
console.log('--- 4. pure transition ---')
const [initial] = initialTransition(checkout)
const [next, actions] = transition(checkout, checkout.resolveState({ value: 'cart', context: { items: 1, paid: false } }), { type: 'CHECKOUT' })
console.log(`from ${show(initial.value)}: CHECKOUT → ${show(next.value)}`)
console.log(`actions to run (none ran yet): ${actions.map((a) => `${a.type}${a.params ? show(a.params) : ''}`).join(', ')}`)
