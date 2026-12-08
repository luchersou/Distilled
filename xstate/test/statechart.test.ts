/**
 * Statechart semantics, through the pure API: no actor, no timers.
 * Actions push to a log, so the tests can check the exact order of effects.
 */
import { describe, expect, it } from 'vitest'
import {
  and,
  assign,
  createMachine,
  getNextSnapshot,
  initialTransition,
  not,
  or,
  raise,
  stateIn,
  transition,
  type AnyMachineSnapshot,
  type MachineConfig,
} from '../src/index.ts'

/** Builds a machine whose entry/exit actions record themselves, and runs events through it. */
function run(config: MachineConfig<any, any>, events: string[] = [], log: string[] = []) {
  const machine = createMachine(decorate(config, log) as MachineConfig<any, any>)
  let [snapshot, actions] = initialTransition(machine)
  actions.forEach((action) => action.exec?.())
  for (const type of events) {
    log.push(`-- ${type}`)
    ;[snapshot, actions] = transition(machine, snapshot, { type })
    actions.forEach((action) => action.exec?.())
  }
  return { machine, snapshot: snapshot as AnyMachineSnapshot, log }
}

function decorate(config: any, log: string[], path: string[] = []): any {
  const name = path.join('.') || '(root)'
  const states = config.states
    ? Object.fromEntries(Object.entries(config.states).map(([key, child]) => [key, decorate(child, log, [...path, key])]))
    : undefined
  return {
    ...config,
    ...(states && { states }),
    entry: [...[config.entry ?? []].flat(), () => log.push(`enter ${name}`)],
    exit: [...[config.exit ?? []].flat(), () => log.push(`exit ${name}`)],
  }
}

describe('targets and the configuration', () => {
  it('enters the initial states outermost first, and writes the value as a tree', () => {
    const { snapshot, log } = run({
      initial: 'a',
      states: { a: { initial: 'a1', states: { a1: {}, a2: {} } }, b: {} },
    })
    expect(snapshot.value).toEqual({ a: 'a1' })
    expect(log).toEqual(['enter (root)', 'enter a', 'enter a.a1'])
  })

  it('exits deepest first, runs the transition actions, then enters outermost first', () => {
    const log: string[] = []
    const { snapshot } = run(
      {
        initial: 'a',
        states: {
          a: { initial: 'a1', states: { a1: { on: { GO: { target: '#b2', actions: () => log.push('transition') } } } } },
          b: { initial: 'b1', states: { b1: {}, b2: { id: 'b2' } } },
        },
      },
      ['GO'],
      log,
    )
    expect(snapshot.value).toEqual({ b: 'b2' })
    expect(log.slice(log.indexOf('-- GO'))).toEqual(['-- GO', 'exit a.a1', 'exit a', 'transition', 'enter b', 'enter b.b2'])
  })

  it('resolves sibling, child (`.child`) and id (`#id`) targets', () => {
    const config = {
      id: 'm',
      initial: 'a',
      states: {
        a: { on: { SIBLING: 'b', CHILD: '.inner', ID: '#deep' }, initial: 'start', states: { start: {}, inner: {} } },
        b: { initial: 'x', states: { x: {}, y: { id: 'deep' } } },
      },
    }
    expect(run(config, ['SIBLING']).snapshot.value).toEqual({ b: 'x' })
    expect(run(config, ['CHILD']).snapshot.value).toEqual({ a: 'inner' })
    expect(run(config, ['ID']).snapshot.value).toEqual({ b: 'y' })
  })

  it('a transition to a child does not exit the parent, unless `reenter`', () => {
    const config = (reenter: boolean) => ({
      initial: 'p',
      states: { p: { initial: 'c1', on: { GO: { target: '.c2', reenter } }, states: { c1: {}, c2: {} } } },
    })
    const plain = run(config(false), ['GO']).log
    expect(plain.slice(plain.indexOf('-- GO'))).toEqual(['-- GO', 'exit p.c1', 'enter p.c2'])
    const reentering = run(config(true), ['GO']).log
    expect(reentering.slice(reentering.indexOf('-- GO'))).toEqual(['-- GO', 'exit p.c1', 'exit p', 'enter p', 'enter p.c2'])
  })

  it('a targetless transition runs its actions and exits nothing', () => {
    const { snapshot, log } = run(
      { initial: 'a', context: { n: 0 }, states: { a: { on: { INC: { actions: assign({ n: ({ context }: any) => context.n + 1 }) } } } } },
      ['INC', 'INC'],
    )
    expect(snapshot.context).toEqual({ n: 2 })
    expect(log).toEqual(['enter (root)', 'enter a', '-- INC', '-- INC'])
  })

  it('throws on a target that does not exist, or a compound state without initial', () => {
    expect(() => createMachine({ initial: 'a', states: { a: { on: { GO: 'nope' } } } })).toThrow("Child state 'nope' does not exist")
    expect(() => createMachine({ initial: 'a', states: { a: { states: { x: {} } } } })).toThrow('No initial state specified')
  })
})

describe('selecting transitions', () => {
  it('the innermost state that handles the event wins', () => {
    const { snapshot } = run(
      { initial: 'p', states: { p: { initial: 'c', on: { E: 'q' }, states: { c: { on: { E: 'd' } }, d: {} } }, q: {} } },
      ['E'],
    )
    expect(snapshot.value).toEqual({ p: 'd' })
  })

  it('takes the first candidate whose guard passes, in order', () => {
    const config = (n: number) => ({
      initial: 'a',
      context: { n },
      states: {
        a: {
          on: {
            E: [
              { target: 'big', guard: ({ context }: any) => context.n > 10 },
              { target: 'small', guard: ({ context }: any) => context.n > 0 },
              { target: 'zero' },
            ],
          },
        },
        big: {},
        small: {},
        zero: {},
      },
    })
    expect([20, 5, 0].map((n) => run(config(n), ['E']).snapshot.value)).toEqual(['big', 'small', 'zero'])
  })

  it('exact descriptors win over partial wildcards, which win over `*`', () => {
    const config = {
      initial: 'a',
      states: { a: { on: { '*': 'any', 'mouse.*': 'mouse', 'mouse.click': 'click' } }, any: {}, mouse: {}, click: {} },
    }
    expect(run(config, ['mouse.click']).snapshot.value).toBe('click')
    expect(run(config, ['mouse.move']).snapshot.value).toBe('mouse')
    expect(run(config, ['key.down']).snapshot.value).toBe('any')
  })

  it('composes guards with and, or, not and stateIn', () => {
    const machine = createMachine(
      {
        type: 'parallel',
        context: { admin: true, banned: false },
        states: {
          mode: { initial: 'edit', states: { edit: {}, view: {} } },
          door: {
            initial: 'closed',
            states: {
              closed: {
                on: {
                  OPEN: { target: 'open', guard: and(['isAdmin', not('isBanned'), or([stateIn({ mode: 'edit' }), () => false])]) },
                },
              },
              open: {},
            },
          },
        },
      },
      { guards: { isAdmin: ({ context }) => context.admin, isBanned: ({ context }) => context.banned } },
    )
    const [initial] = initialTransition(machine)
    expect(getNextSnapshot(machine, initial, { type: 'OPEN' }).value).toEqual({ mode: 'edit', door: 'open' })
    const banned = machine.resolveState({ value: { mode: 'edit', door: 'closed' }, context: { admin: true, banned: true } })
    expect(getNextSnapshot(machine, banned, { type: 'OPEN' }).value).toEqual({ mode: 'edit', door: 'closed' })
  })
})

describe('parallel states', () => {
  const player = {
    id: 'player',
    type: 'parallel' as const,
    states: {
      playback: { initial: 'paused', states: { paused: { on: { PLAY: 'playing' } }, playing: { on: { PAUSE: 'paused', STOP_ALL: '#player.volume.muted' } } } },
      volume: { initial: 'loud', states: { loud: { on: { MUTE: 'muted', PLAY: 'quiet' } }, quiet: {}, muted: {} } },
    },
  }

  it('enters every region, and one event can move several regions', () => {
    const { snapshot } = run(player, ['PLAY'])
    expect(snapshot.value).toEqual({ playback: 'playing', volume: 'quiet' })
  })

  it('a transition from one region into another exits the whole parallel state', () => {
    const { snapshot, log } = run(player, ['PLAY', 'STOP_ALL'])
    expect(snapshot.value).toEqual({ playback: 'paused', volume: 'muted' })
    expect(log.slice(log.indexOf('-- STOP_ALL'))).toEqual([
      '-- STOP_ALL',
      'exit volume.quiet',
      'exit volume',
      'exit playback.playing',
      'exit playback',
      'enter playback',
      'enter playback.paused',
      'enter volume',
      'enter volume.muted',
    ])
  })
})

describe('eventless transitions and raised events', () => {
  it('`always` is taken as soon as its guard holds, in the same macrostep', () => {
    const { snapshot } = run(
      {
        initial: 'counting',
        context: { n: 0 },
        states: {
          counting: {
            always: { target: 'full', guard: ({ context }: any) => context.n >= 2 },
            on: { ADD: { actions: assign({ n: ({ context }: any) => context.n + 1 }) } },
          },
          full: {},
        },
      },
      ['ADD', 'ADD'],
    )
    expect(snapshot.value).toBe('full')
  })

  it('raised events are handled before the macrostep ends, in the order raised', () => {
    const { snapshot, log } = run(
      {
        initial: 'a',
        states: {
          a: { on: { GO: { target: 'b', actions: [raise({ type: 'ONE' }), raise({ type: 'TWO' })] } } },
          b: { on: { ONE: 'c' } },
          c: { on: { TWO: 'd' } },
          d: {},
        },
      },
      ['GO'],
    )
    expect(snapshot.value).toBe('d')
    expect(log.filter((line) => line.startsWith('enter') || line.startsWith('--'))).toEqual([
      'enter (root)',
      'enter a',
      '-- GO',
      'enter b',
      'enter c',
      'enter d',
    ])
  })
})

describe('final states and history', () => {
  it('a final child raises done.state for its parent, with output', () => {
    const { snapshot } = run(
      {
        initial: 'form',
        context: { result: undefined },
        states: {
          form: {
            initial: 'editing',
            states: { editing: { on: { SUBMIT: 'submitted' } }, submitted: { type: 'final', output: { id: 7 } } },
            onDone: { target: 'thanks', actions: assign({ result: ({ event }: any) => event.output }) },
          },
          thanks: {},
        },
      },
      ['SUBMIT'],
    )
    expect(snapshot.value).toBe('thanks')
    expect(snapshot.context.result).toEqual({ id: 7 })
  })

  it('a parallel state is done when every region is', () => {
    const config = {
      initial: 'work',
      states: {
        work: {
          type: 'parallel' as const,
          onDone: 'finished',
          states: {
            a: { initial: 'go', states: { go: { on: { A: 'end' } }, end: { type: 'final' as const } } },
            b: { initial: 'go', states: { go: { on: { B: 'end' } }, end: { type: 'final' as const } } },
          },
        },
        finished: {},
      },
    }
    expect(run(config, ['A']).snapshot.value).toEqual({ work: { a: 'end', b: 'go' } })
    expect(run(config, ['A', 'B']).snapshot.value).toBe('finished')
  })

  it('a top-level final state finishes the machine with its output', () => {
    const { snapshot, log } = run(
      { initial: 'a', context: { total: 3 }, states: { a: { on: { END: 'end' } }, end: { type: 'final' } }, output: ({ context }: any) => context.total },
      ['END'],
    )
    expect(snapshot.status).toBe('done')
    expect(snapshot.output).toBe(3)
    expect(log.slice(-2)).toEqual(['exit end', 'exit (root)'])
  })

  it('shallow history returns to the last child; deep history to the last leaf', () => {
    const config = (history: 'shallow' | 'deep') => ({
      initial: 'on',
      states: {
        on: {
          initial: 'a',
          states: {
            a: { on: { NEXT: 'b' } },
            b: { initial: 'b1', states: { b1: { on: { NEXT: 'b2' } }, b2: {} } },
            hist: { type: 'history' as const, history },
          },
          on: { OFF: 'off' },
        },
        off: { on: { BACK: 'on.hist', RESTART: 'on' } },
      },
    })
    expect(run(config('shallow'), ['NEXT', 'NEXT', 'OFF', 'BACK']).snapshot.value).toEqual({ on: { b: 'b1' } })
    expect(run(config('deep'), ['NEXT', 'NEXT', 'OFF', 'BACK']).snapshot.value).toEqual({ on: { b: 'b2' } })
    expect(run(config('deep'), ['NEXT', 'NEXT', 'OFF', 'RESTART']).snapshot.value).toEqual({ on: 'a' })
  })

  it('deep history restores every region of a parallel state; without a record, it enters them all', () => {
    const config = {
      initial: 'off',
      states: {
        off: { on: { POWER: 'on.hist' } },
        on: {
          type: 'parallel' as const,
          on: { POWER: 'off' },
          states: {
            playback: { initial: 'paused', states: { paused: { on: { PLAY: 'playing' } }, playing: {} } },
            volume: { initial: 'normal', states: { normal: { on: { MUTE: 'muted' } }, muted: {} } },
            hist: { type: 'history' as const, history: 'deep' as const },
          },
        },
      },
    }
    expect(run(config, ['POWER']).snapshot.value).toEqual({ on: { playback: 'paused', volume: 'normal' } })
    expect(run(config, ['POWER', 'PLAY', 'MUTE', 'POWER', 'POWER']).snapshot.value).toEqual({ on: { playback: 'playing', volume: 'muted' } })
  })

  it('history without a record goes to its default target', () => {
    const { snapshot } = run(
      {
        initial: 'off',
        states: {
          on: { initial: 'a', states: { a: {}, b: {}, hist: { type: 'history', target: 'b' } } },
          off: { on: { BACK: 'on.hist' } },
        },
      },
      ['BACK'],
    )
    expect(snapshot.value).toEqual({ on: 'b' })
  })
})

describe('snapshot helpers', () => {
  const { snapshot } = run({
    initial: 'checkout',
    states: {
      checkout: {
        initial: 'payment',
        tags: 'busy',
        meta: { title: 'Checkout' },
        states: { payment: { tags: ['form'], on: { PAY: 'done' } }, done: {} },
      },
    },
  })

  it('matches by value, partial value or dotted path', () => {
    expect(snapshot.matches('checkout')).toBe(true)
    expect(snapshot.matches({ checkout: 'payment' })).toBe(true)
    expect(snapshot.matches('checkout.payment')).toBe(true)
    expect(snapshot.matches({ checkout: 'done' })).toBe(false)
  })

  it('collects tags and meta from every active state, and knows which events it can take', () => {
    expect([...snapshot.tags].sort()).toEqual(['busy', 'form'])
    expect(snapshot.hasTag('busy')).toBe(true)
    expect(snapshot.getMeta()).toEqual({ '(machine).checkout': { title: 'Checkout' } })
    expect(snapshot.can({ type: 'PAY' })).toBe(true)
    expect(snapshot.can({ type: 'REFUND' })).toBe(false)
  })

  it('the pure API runs nothing: it returns the actions to run', () => {
    let ran = false
    const machine = createMachine({ initial: 'a', states: { a: { on: { GO: { target: 'b', actions: () => (ran = true) } } }, b: {} } })
    const [initial] = initialTransition(machine)
    const [next, actions] = transition(machine, initial, { type: 'GO' })
    expect(next.value).toBe('b')
    expect(ran).toBe(false)
    expect(actions).toHaveLength(1)
    actions[0]!.exec!()
    expect(ran).toBe(true)
    expect(initial.value).toBe('a') // snapshots are never mutated
  })
})
