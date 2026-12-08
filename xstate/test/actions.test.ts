import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  assign,
  cancel,
  createActor,
  createMachine,
  emit,
  fromCallback,
  initialTransition,
  log,
  raise,
  sendParent,
  sendTo,
  setup,
  transition,
} from '../src/index.ts'

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

describe('assign', () => {
  it('later actions in the same transition see the new context', () => {
    const seen: number[] = []
    const machine = createMachine({
      context: { n: 1 },
      on: {
        GO: {
          actions: [
            assign({ n: ({ context }) => context.n * 10 }),
            ({ context }) => seen.push(context.n),
            assign(({ context }) => ({ n: context.n + 1 })),
            ({ context }) => seen.push(context.n),
          ],
        },
      },
    })
    const actor = createActor(machine).start()
    actor.send({ type: 'GO' })
    expect(seen).toEqual([10, 11])
    expect(actor.getSnapshot().context.n).toBe(11)
  })

  it('takes the context from input', () => {
    const machine = createMachine({ context: ({ input }: { input: { start: number } }) => ({ n: input.start }) })
    expect(createActor(machine, { input: { start: 5 } }).getSnapshot().context).toEqual({ n: 5 })
  })
})

describe('named implementations', () => {
  it('setup provides actions, guards and delays by name; params are passed along', () => {
    const calls: unknown[] = []
    const machine = setup({
      types: {} as { context: { level: number }; events: { type: 'UP' } },
      actions: {
        track: (_args, params: { label: string }) => calls.push(params.label),
        bump: assign({ level: ({ context }) => context.level + 1 }),
      },
      guards: { belowMax: ({ context }, params: { max: number }) => context.level < params.max },
    }).createMachine({
      context: { level: 0 },
      on: {
        UP: {
          guard: { type: 'belowMax', params: { max: 2 } },
          actions: ['bump', { type: 'track', params: { label: 'up' } }],
        },
      },
    })
    const actor = createActor(machine).start()
    for (let i = 0; i < 5; i++) actor.send({ type: 'UP' })
    expect(actor.getSnapshot().context.level).toBe(2)
    expect(calls).toEqual(['up', 'up'])
  })

  it('provide() swaps implementations without touching the chart', () => {
    const calls: string[] = []
    const machine = createMachine({ entry: 'notify' }, { actions: { notify: () => calls.push('real') } })
    createActor(machine.provide({ actions: { notify: () => calls.push('test double') } })).start()
    expect(calls).toEqual(['test double'])
  })
})

describe('delayed events', () => {
  it('a delayed raise fires later, and cancel() stops it', () => {
    const machine = createMachine({
      initial: 'waiting',
      states: {
        waiting: {
          entry: raise({ type: 'TIMEOUT' }, { delay: 1000, id: 'timeout' }),
          on: { TIMEOUT: 'timedOut', CANCEL: { actions: cancel('timeout') } },
        },
        timedOut: {},
      },
    })
    const fires = createActor(machine).start()
    vi.advanceTimersByTime(1000)
    expect(fires.getSnapshot().value).toBe('timedOut')

    const cancelled = createActor(machine).start()
    cancelled.send({ type: 'CANCEL' })
    vi.advanceTimersByTime(5000)
    expect(cancelled.getSnapshot().value).toBe('waiting')
  })

  it('`after` is a delayed transition, cancelled when the state is left', () => {
    const machine = setup({ delays: { short: 100 } }).createMachine({
      initial: 'green',
      states: {
        green: { after: { short: 'yellow' }, on: { EMERGENCY: 'red' } },
        yellow: { after: { 50: 'red' } },
        red: {},
      },
    })
    const actor = createActor(machine).start()
    vi.advanceTimersByTime(100)
    expect(actor.getSnapshot().value).toBe('yellow')
    vi.advanceTimersByTime(50)
    expect(actor.getSnapshot().value).toBe('red')

    const interrupted = createActor(machine).start()
    interrupted.send({ type: 'EMERGENCY' })
    expect(interrupted.system.scheduledCount).toBe(0)
  })
})

describe('talking to other actors', () => {
  it('sendTo a child and sendParent back', () => {
    const child = createMachine({ on: { PING: { actions: sendParent({ type: 'PONG' }) } } })
    const parent = createMachine({
      context: { pongs: 0 },
      invoke: { id: 'child', src: child },
      on: {
        START: { actions: sendTo('child', { type: 'PING' }) },
        PONG: { actions: assign({ pongs: ({ context }) => context.pongs + 1 }) },
      },
    })
    const actor = createActor(parent).start()
    actor.send({ type: 'START' })
    actor.send({ type: 'START' })
    expect(actor.getSnapshot().context.pongs).toBe(2)
  })

  it('emit() reaches listeners registered with actor.on()', () => {
    const machine = createMachine({ on: { SAVE: { actions: emit({ type: 'saved', id: 1 }) } } })
    const actor = createActor(machine).start()
    const heard: unknown[] = []
    actor.on('saved', (event) => heard.push(event))
    actor.on('*', () => heard.push('wildcard'))
    actor.send({ type: 'SAVE' })
    expect(heard).toEqual([{ type: 'saved', id: 1 }, 'wildcard'])
  })

  it('log() goes to the actor logger', () => {
    const lines: unknown[][] = []
    const machine = setup({ types: {} as { context: { n: number } } }).createMachine({
      context: { n: 1 },
      entry: log(({ context }) => `n = ${context.n}`, 'debug'),
    })
    createActor(machine, { logger: (...args) => lines.push(args) }).start()
    expect(lines).toEqual([['debug', 'n = 1']])
  })

  it('in the pure API, effects are returned with their resolved params, not run', () => {
    const machine = createMachine({
      initial: 'a',
      invoke: { id: 'helper', src: fromCallback(() => {}) },
      states: { a: { on: { GO: { actions: [sendTo('helper', { type: 'HI' }), raise({ type: 'LATER' }, { delay: 500 })] } } } },
    })
    const [initial] = initialTransition(machine)
    const [, actions] = transition(machine, initial, { type: 'GO' })
    expect(actions.map((a) => a.type)).toEqual(['xstate.sendTo', 'xstate.raise'])
    expect(actions[1]!.params).toMatchObject({ event: { type: 'LATER' }, delay: 500 })
  })
})
