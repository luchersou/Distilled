import { describe, expectTypeOf, it } from 'vitest'
import { assign, createActor, createMachine, fromPromise, setup, type ExtractEvent } from '../src/index.ts'

type Events = { type: 'ADD'; amount: number } | { type: 'RESET' } | { type: 'mouse.click'; x: number } | { type: 'mouse.move'; x: number }

describe('types', () => {
  it('ExtractEvent narrows by exact type, partial wildcard and *', () => {
    expectTypeOf<ExtractEvent<Events, 'ADD'>>().toEqualTypeOf<{ type: 'ADD'; amount: number }>()
    expectTypeOf<ExtractEvent<Events, 'mouse.*'>>().toEqualTypeOf<{ type: 'mouse.click'; x: number } | { type: 'mouse.move'; x: number }>()
    expectTypeOf<ExtractEvent<Events, '*'>>().toEqualTypeOf<Events>()
  })

  it('setup types the context and narrows the event in each transition', () => {
    const machine = setup({ types: {} as { context: { total: number }; events: Events } }).createMachine({
      context: { total: 0 },
      on: {
        ADD: {
          actions: [
            ({ context, event }) => {
              expectTypeOf(context).toEqualTypeOf<{ total: number }>()
              expectTypeOf(event).toEqualTypeOf<{ type: 'ADD'; amount: number }>()
            },
            assign({ total: ({ context, event }) => context.total + event.amount }),
          ],
        },
        'mouse.*': {
          guard: ({ event }) => {
            expectTypeOf(event.x).toEqualTypeOf<number>()
            return true
          },
        },
      },
    })

    const actor = createActor(machine)
    expectTypeOf(actor.getSnapshot().context).toEqualTypeOf<{ total: number }>()
    actor.send({ type: 'ADD', amount: 1 })
    // @ts-expect-error: not one of the machine's events
    actor.send({ type: 'SUBTRACT' })
    // @ts-expect-error: ADD needs an amount
    actor.send({ type: 'ADD' })
  })

  it('createMachine infers the context from `context`, and input from the factory', () => {
    const machine = createMachine({
      context: ({ input }: { input: { start: number } }) => ({ count: input.start, label: 'x' }),
      entry: ({ context }) => {
        expectTypeOf(context).toEqualTypeOf<{ count: number; label: string }>()
      },
    })
    createActor(machine, { input: { start: 1 } })
    expectTypeOf(createActor(machine).getSnapshot().context.count).toEqualTypeOf<number>()
  })

  it('promise logic carries its output and input types', () => {
    const logic = fromPromise(async ({ input }: { input: { id: number } }) => ({ name: `user ${input.id}` }))
    const actor = createActor(logic, { input: { id: 1 } })
    expectTypeOf(actor.getSnapshot().output).toEqualTypeOf<{ name: string } | undefined>()
  })
})
