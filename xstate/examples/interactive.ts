/**
 * Drive a machine from the terminal: `npm run interactive`.
 *
 * Type an event name (PLAY, MUTE, POWER...) and see what the machine does:
 * the actions it runs, in order, the new state as a tree, the context, and
 * which events it accepts now. Typing an event it does not accept changes
 * nothing, which is the point of a state machine. While a track is playing,
 * a timer (`after`) moves to the next track every 8 seconds by itself.
 * Type `help` for the commands, `quit` (or Ctrl+D) to leave.
 */
import { createInterface } from 'node:readline'
import { assign, createActor, setup, type StateValue } from '../src/index.ts'

type PlayerEvent =
  | { type: 'POWER' }
  | { type: 'PLAY' }
  | { type: 'PAUSE' }
  | { type: 'STOP' }
  | { type: 'NEXT' }
  | { type: 'MUTE' }
  | { type: 'UNMUTE' }
  | { type: 'VOLUME_UP' }
  | { type: 'VOLUME_DOWN' }

const say = (text: string) => console.log(`   · ${text}`)

const player = setup({
  types: {} as { context: { track: number; volume: number }; events: PlayerEvent },
  actions: {
    say: (_, params: { text: string }) => say(params.text),
    nextTrack: assign({ track: ({ context }) => (context.track % 5) + 1 }),
  },
  guards: {
    canGoUp: ({ context }) => context.volume < 10,
    canGoDown: ({ context }) => context.volume > 0,
  },
  delays: { trackLength: 8000 },
}).createMachine({
  id: 'player',
  initial: 'off',
  context: { track: 1, volume: 5 },
  states: {
    off: {
      entry: { type: 'say', params: { text: 'entry: off (the display goes dark)' } },
      // Deep history: power back on exactly where we were, in both regions.
      on: { POWER: 'on.resume' },
    },
    on: {
      type: 'parallel',
      entry: { type: 'say', params: { text: 'entry: on' } },
      exit: { type: 'say', params: { text: 'exit: on (remembering where we were)' } },
      on: { POWER: 'off' },
      states: {
        playback: {
          initial: 'stopped',
          states: {
            stopped: { on: { PLAY: 'playing' } },
            playing: {
              entry: ({ context }) => say(`entry: playing track ${context.track}`),
              exit: { type: 'say', params: { text: 'exit: playing' } },
              after: { trackLength: { target: 'playing', reenter: true, actions: ['nextTrack', { type: 'say', params: { text: 'track ended' } }] } },
              on: { PAUSE: 'paused', STOP: 'stopped', NEXT: { target: 'playing', reenter: true, actions: 'nextTrack' } },
            },
            paused: { on: { PLAY: 'playing', STOP: 'stopped' } },
          },
        },
        sound: {
          initial: 'audible',
          states: {
            audible: {
              on: {
                MUTE: 'muted',
                VOLUME_UP: { guard: 'canGoUp', actions: assign({ volume: ({ context }) => context.volume + 1 }) },
                VOLUME_DOWN: { guard: 'canGoDown', actions: assign({ volume: ({ context }) => context.volume - 1 }) },
              },
            },
            muted: { on: { UNMUTE: 'audible' } },
          },
        },
        resume: { type: 'history', history: 'deep' },
      },
    },
  },
})

const ALL_EVENTS: PlayerEvent['type'][] = ['POWER', 'PLAY', 'PAUSE', 'STOP', 'NEXT', 'MUTE', 'UNMUTE', 'VOLUME_UP', 'VOLUME_DOWN']

/** The state value drawn as an indented tree. */
function drawTree(value: StateValue, indent = '   '): string[] {
  if (typeof value === 'string') return [`${indent}${value}`]
  return Object.entries(value).flatMap(([key, child]) =>
    typeof child === 'string' ? [`${indent}${key}: ${child}`] : [`${indent}${key}`, ...drawTree(child, `${indent}  `)],
  )
}

const actor = createActor(player)
actor.subscribe((snapshot) => {
  console.log(drawTree(snapshot.value).join('\n'))
  console.log(`   context: track ${snapshot.context.track}, volume ${snapshot.context.volume}`)
  const accepted = ALL_EVENTS.filter((type) => snapshot.can({ type }))
  console.log(`   accepts: ${accepted.join(' ')}`)
})

console.log('A music player. Type an event (or `help`).\n')
actor.start()

const rl = createInterface({ input: process.stdin, output: process.stdout, prompt: '> ' })
rl.prompt()
rl.on('line', (line) => {
  const input = line.trim().toUpperCase()
  if (input === 'QUIT' || input === 'EXIT') return rl.close()
  if (input === 'HELP' || input === '') {
    console.log(`   events: ${ALL_EVENTS.join(' ')}\n   quit to leave`)
  } else if (!ALL_EVENTS.includes(input as PlayerEvent['type'])) {
    console.log(`   unknown event "${input}"`)
  } else if (!actor.getSnapshot().can({ type: input } as PlayerEvent)) {
    console.log(`   ${input} is ignored in this state (nothing changes)`)
  } else {
    actor.send({ type: input } as PlayerEvent)
  }
  rl.prompt()
})
rl.on('close', () => {
  actor.stop() // also cancels the pending track timer, so the process can exit
  console.log('\nbye')
})
