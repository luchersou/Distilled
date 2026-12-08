/**
 * Guards: conditions on transitions.
 *
 * A guard decides whether a transition is *enabled*. It is evaluated while
 * transitions are selected, before anything changes, so it must be pure and
 * synchronous: a guard that fetches or mutates would make the same event
 * mean different things on replay.
 *
 * Besides inline predicates and named ones (from `setup({ guards })`),
 * guards compose: `and([...])`, `or([...])`, `not(g)`, and `stateIn(value)`
 * checks another part of the machine (handy across parallel regions).
 */
import { matchesState, toStateValue } from './snapshot.ts'
import type { AnyEventObject, AnyMachineSnapshot, BuiltinGuard, Guard, StateValue } from './types.ts'

export function evaluateGuard(guard: Guard<any, any>, context: unknown, event: AnyEventObject, snapshot: AnyMachineSnapshot): boolean {
  const args = { context, event }
  if (typeof guard === 'function') return guard(args, undefined)

  const { type, params } = typeof guard === 'string' ? { type: guard, params: undefined } : (guard as { type: string; params?: unknown })
  if (isBuiltinGuard(guard)) return guard.check(args, snapshot)

  const implementation = snapshot.machine.implementations.guards[type]
  if (implementation === undefined) throw new Error(`Guard '${type}' is not implemented.`)
  if (isBuiltinGuard(implementation)) return implementation.check(args, snapshot)
  const resolvedParams = typeof params === 'function' ? params(args) : params
  return implementation(args, resolvedParams)
}

function isBuiltinGuard(guard: unknown): guard is BuiltinGuard {
  return typeof guard === 'object' && guard !== null && 'check' in guard
}

export function and(guards: Guard<any, any>[]): BuiltinGuard {
  return {
    type: 'xstate.and',
    check: ({ context, event }, snapshot) => guards.every((g) => evaluateGuard(g, context, event, snapshot)),
  }
}

export function or(guards: Guard<any, any>[]): BuiltinGuard {
  return {
    type: 'xstate.or',
    check: ({ context, event }, snapshot) => guards.some((g) => evaluateGuard(g, context, event, snapshot)),
  }
}

export function not(guard: Guard<any, any>): BuiltinGuard {
  return {
    type: 'xstate.not',
    check: ({ context, event }, snapshot) => !evaluateGuard(guard, context, event, snapshot),
  }
}

/** True when the machine is in the given state: `stateIn({ volume: 'muted' })` or `stateIn('#player.muted')`. */
export function stateIn(state: StateValue): BuiltinGuard {
  return {
    type: 'xstate.stateIn',
    check: (_args, snapshot) => {
      if (typeof state === 'string' && state.startsWith('#')) {
        const node = snapshot.machine.getStateNodeById(state.slice(1))
        return snapshot._nodes.includes(node)
      }
      return matchesState(toStateValue(state), snapshot.value)
    },
  }
}
