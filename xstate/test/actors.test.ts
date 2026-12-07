import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  assign,
  createActor,
  createMachine,
  fromCallback,
  fromPromise,
  fromTransition,
  raise,
  sendTo,
  stopChild,
  toPromise,
  waitFor,
  type AnyActorRef,
} from '../src/index.ts'

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

const toggle = createMachine({
  initial: 'off',
  states: { off: { on: { TOGGLE: 'on' } }, on: { on: { TOGGLE: 'off' } } },
})

describe('the actor', () => {
  it('computes the initial snapshot at creation, but runs nothing before start()', () => {
    const calls: string[] = []
    const machine = createMachine({ entry: () => calls.push('entry') })
    const actor = createActor(machine)
    expect(actor.getSnapshot().status).toBe('active')
    expect(calls).toEqual([])
    actor.start()
    expect(calls).toEqual(['entry'])
  })

  it('notifies observers of each snapshot, and queues events sent before start', () => {
    const actor = createActor(toggle)
    const values: unknown[] = []
    actor.subscribe((snapshot) => values.push(snapshot.value))
    actor.send({ type: 'TOGGLE' })
    actor.start()
    actor.send({ type: 'TOGGLE' })
    expect(values).toEqual(['off', 'on', 'off'])
  })

  it('handles one event to completion before the next (run-to-completion)', () => {
    const order: string[] = []
    let actor!: AnyActorRef
    const machine = createMachine({
      initial: 'a',
      states: {
        a: {
          on: {
            FIRST: {
              target: 'b',
              actions: () => {
                actor.send({ type: 'SECOND' }) // queued, not handled here
                order.push('first done')
              },
            },
          },
        },
        b: { entry: () => order.push('entered b'), on: { SECOND: { target: 'c', actions: () => order.push('second') } } },
        c: {},
      },
    })
    actor = createActor(machine).start()
    actor.send({ type: 'FIRST' })
    expect(order).toEqual(['first done', 'entered b', 'second'])
    expect(actor.getSnapshot().value).toBe('c')
  })

  it('completes when the machine reaches a top-level final state', async () => {
    const machine = createMachine({ initial: 'a', states: { a: { on: { END: 'end' } }, end: { type: 'final' } }, output: () => 'bye' })
    const actor = createActor(machine).start()
    let completed = false
    actor.subscribe({ complete: () => (completed = true) })
    actor.send({ type: 'END' })
    expect(completed).toBe(true)
    expect(actor.status).toBe('stopped')
    expect(await toPromise(actor)).toBe('bye')
  })

  it('an error in an action puts the actor in error and reaches error observers', () => {
    const machine = createMachine({
      on: {
        BOOM: {
          actions: () => {
            throw new Error('kaboom')
          },
        },
      },
    })
    const actor = createActor(machine).start()
    const errors: unknown[] = []
    actor.subscribe({ error: (error) => errors.push((error as Error).message) })
    actor.send({ type: 'BOOM' })
    expect(errors).toEqual(['kaboom'])
    expect(actor.getSnapshot().status).toBe('error')
  })

  it('waitFor resolves when a condition holds, or rejects on timeout', async () => {
    const machine = createMachine({ initial: 'a', states: { a: { after: { 1000: 'b' } }, b: {} } })
    const actor = createActor(machine).start()
    const waiting = waitFor(actor, (snapshot) => snapshot.matches('b'))
    vi.advanceTimersByTime(1000)
    expect((await waiting).value).toBe('b')

    const never = waitFor(createActor(toggle).start(), (snapshot) => snapshot.matches('nowhere'), { timeout: 100 })
    vi.advanceTimersByTime(100)
    await expect(never).rejects.toThrow('Timeout of 100 ms exceeded')
  })
})

describe('invoke', () => {
  it('a promise: onDone with its output, or onError with its error', async () => {
    const machine = createMachine({
      initial: 'loading',
      context: { user: undefined as unknown, error: undefined as unknown },
      states: {
        loading: {
          invoke: {
            src: 'fetchUser',
            input: ({ context }: any) => ({ id: context.id ?? 1 }),
            onDone: { target: 'ready', actions: assign({ user: ({ event }) => event.output }) },
            onError: { target: 'failed', actions: assign({ error: ({ event }) => (event.error as Error).message }) },
          },
        },
        ready: {},
        failed: {},
      },
    })
    const ok = createActor(machine.provide({ actors: { fetchUser: fromPromise(async ({ input }) => ({ id: input.id, name: 'Ana' })) } })).start()
    await vi.runAllTimersAsync()
    expect(ok.getSnapshot().value).toBe('ready')
    expect(ok.getSnapshot().context.user).toEqual({ id: 1, name: 'Ana' })

    const ko = createActor(machine.provide({ actors: { fetchUser: fromPromise(async () => Promise.reject(new Error('404'))) } })).start()
    await vi.runAllTimersAsync()
    expect(ko.getSnapshot().value).toBe('failed')
    expect(ko.getSnapshot().context.error).toBe('404')
  })

  it('leaving the state stops the invoked actor: the promise is aborted and its result ignored', async () => {
    let signal!: AbortSignal
    let resolve!: (value: string) => void
    const machine = createMachine({
      initial: 'loading',
      states: {
        loading: {
          invoke: {
            src: fromPromise(({ signal: s }) => {
              signal = s
              return new Promise<string>((r) => (resolve = r))
            }),
            onDone: 'loaded',
          },
          on: { CANCEL: 'idle' },
        },
        loaded: {},
        idle: {},
      },
    })
    const actor = createActor(machine).start()
    expect(Object.keys(actor.getSnapshot().children)).toHaveLength(1)
    actor.send({ type: 'CANCEL' })
    expect(signal.aborted).toBe(true)
    expect(actor.getSnapshot().children).toEqual({})
    resolve('too late')
    await vi.runAllTimersAsync()
    expect(actor.getSnapshot().value).toBe('idle')
  })

  it('a callback: sendBack to the parent, receive from it, cleanup on exit', () => {
    const log: string[] = []
    const machine = createMachine({
      initial: 'listening',
      context: { ticks: 0 },
      states: {
        listening: {
          invoke: {
            id: 'ticker',
            src: fromCallback(({ sendBack, receive }) => {
              const id = setInterval(() => sendBack({ type: 'TICK' }), 100)
              receive((event) => log.push(`child got ${event.type}`))
              return () => {
                clearInterval(id)
                log.push('cleanup')
              }
            }),
          },
          on: {
            TICK: { actions: assign({ ticks: ({ context }) => context.ticks + 1 }) },
            PING: { actions: sendTo('ticker', { type: 'PING' }) },
            STOP: 'stopped',
          },
        },
        stopped: {},
      },
    })
    const actor = createActor(machine).start()
    vi.advanceTimersByTime(350)
    actor.send({ type: 'PING' })
    actor.send({ type: 'STOP' })
    vi.advanceTimersByTime(1000)
    expect(actor.getSnapshot().context.ticks).toBe(3)
    expect(log).toEqual(['child got PING', 'cleanup'])
  })

  it('a child machine: its output arrives with xstate.done.actor', () => {
    const child = createMachine({
      initial: 'working',
      context: ({ input }: { input: { n: number } }) => ({ n: input.n }),
      states: { working: { on: { FINISH: 'done' } }, done: { type: 'final' } },
      output: ({ context }) => context.n * 2,
    })
    const parent = createMachine({
      initial: 'waiting',
      context: { result: 0 },
      states: {
        waiting: {
          invoke: { id: 'worker', src: child, input: { n: 21 }, onDone: { target: 'finished', actions: assign({ result: ({ event }) => event.output }) } },
          on: { GO: { actions: sendTo('worker', { type: 'FINISH' }) } },
        },
        finished: {},
      },
    })
    const actor = createActor(parent).start()
    actor.send({ type: 'GO' })
    expect(actor.getSnapshot().value).toBe('finished')
    expect(actor.getSnapshot().context.result).toBe(42)
  })

  it('an unhandled child error takes the parent down too', () => {
    const parent = createMachine({
      invoke: {
        src: fromTransition(() => {
          throw new Error('child broke')
        }, null),
        id: 'fragile',
      },
      on: { POKE: { actions: sendTo('fragile', { type: 'ANY' }) } },
    })
    const actor = createActor(parent).start()
    const errors: string[] = []
    actor.subscribe({ error: (error) => errors.push((error as Error).message) })
    actor.send({ type: 'POKE' })
    expect(actor.getSnapshot().status).toBe('error')
    expect(errors).toEqual(['child broke'])
  })
})

describe('spawn and the system', () => {
  it('spawns children in assign, and stops them with stopChild', () => {
    const counter = fromTransition((count: number, event: { type: string }) => (event.type === 'INC' ? count + 1 : count), 0)
    const machine = createMachine({
      context: { counters: [] as AnyActorRef[] },
      on: {
        ADD: { actions: assign({ counters: ({ context, spawn }) => [...context.counters, spawn(counter, { id: `c${context.counters.length}` })] }) },
        INC_ALL: { actions: ({ context }) => context.counters.forEach((c: AnyActorRef) => c.send({ type: 'INC' })) },
        REMOVE_FIRST: { actions: stopChild('c0') },
      },
    })
    const actor = createActor(machine).start()
    actor.send({ type: 'ADD' })
    actor.send({ type: 'ADD' })
    actor.send({ type: 'INC_ALL' })
    const [first, second] = actor.getSnapshot().context.counters
    expect(first!.getSnapshot().context).toBe(1)
    expect(Object.keys(actor.getSnapshot().children)).toEqual(['c0', 'c1'])
    actor.send({ type: 'REMOVE_FIRST' })
    expect(first!.status).toBe('stopped')
    expect(second!.status).toBe('running')
    expect(Object.keys(actor.getSnapshot().children)).toEqual(['c1'])
  })

  it('a systemId makes an actor reachable from anywhere in the system', () => {
    const logger = fromTransition((lines: string[], event: { type: string; line?: string }) => [...lines, event.line ?? ''], [] as string[])
    const deep = createMachine({ entry: ({ system }) => system.get('logger')!.send({ type: 'LOG', line: 'hello from deep' }) })
    const root = createMachine({
      invoke: [
        { src: logger, systemId: 'logger' },
        { src: createMachine({ invoke: { src: deep } }) },
      ],
    })
    const actor = createActor(root).start()
    expect(actor.system.get('logger')!.getSnapshot().context).toEqual(['hello from deep'])
  })

  it('stopping an actor stops its children and cancels its timers', () => {
    const child = createMachine({ entry: raise({ type: 'X' }, { delay: 1000 }) })
    const machine = createMachine({ invoke: { id: 'child', src: child }, entry: raise({ type: 'Y' }, { delay: 1000 }) })
    const actor = createActor(machine).start()
    const childRef = actor.getSnapshot().children.child!
    expect(actor.system.scheduledCount).toBe(2)
    actor.stop()
    expect(actor.getSnapshot().status).toBe('stopped')
    expect(childRef.status).toBe('stopped')
    expect(actor.system.scheduledCount).toBe(0)
  })
})
