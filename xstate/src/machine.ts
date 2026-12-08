/**
 * StateMachine: a statechart packaged as actor logic.
 *
 * A machine is a value, not a running thing. It knows how to make an
 * initial snapshot and how to compute the next snapshot from a snapshot and
 * an event (`transition`). That is the same interface a promise or a
 * reducer offers (see types.ts, ActorLogic), which is why the actor that
 * runs a machine is the same Actor class that runs everything else.
 *
 * Implementations (named actions, guards, actors, delays) are kept apart
 * from the config, so the same chart can be given different behavior with
 * `machine.provide({...})`, e.g. in tests.
 */
import { initialMicrostep, macrostep, selectTransitions } from './algorithm.ts'
import { createChildSpawner } from './actions.ts'
import { createMachineSnapshot, getAllStateNodesFromValue, toStateValue } from './snapshot.ts'
import { StateNode, type TransitionDefinition } from './state-node.ts'
import type {
  ActorLogic,
  ActorScope,
  AnyEventObject,
  AnyActorRef,
  EventObject,
  MachineConfig,
  MachineContext,
  MachineImplementations,
  MachineSnapshot,
  StateValue,
} from './types.ts'

export class StateMachine<TContext extends MachineContext, TEvent extends EventObject, TInput, TOutput>
  implements ActorLogic<MachineSnapshot<TContext, TEvent, TOutput>, TEvent, TInput>
{
  readonly id: string
  readonly config: MachineConfig<TContext, TEvent, TInput, TOutput>
  readonly implementations: MachineImplementations
  /** Every state node by id. Filled while the tree is built. */
  readonly idMap = new Map<string, StateNode>()
  readonly root: StateNode

  constructor(config: MachineConfig<TContext, TEvent, TInput, TOutput>, implementations: Partial<MachineImplementations> = {}) {
    this.config = config
    this.id = config.id ?? '(machine)'
    this.implementations = {
      actions: implementations.actions ?? {},
      guards: implementations.guards ?? {},
      actors: implementations.actors ?? {},
      delays: implementations.delays ?? {},
    }
    this.root = new StateNode(config as MachineConfig<any, any>, { key: this.id, machine: this })
    this.root.initialize()
  }

  /** The same chart with some implementations replaced. */
  provide(implementations: Partial<MachineImplementations>): StateMachine<TContext, TEvent, TInput, TOutput> {
    const { actions, guards, actors, delays } = this.implementations
    return new StateMachine(this.config, {
      actions: { ...actions, ...implementations.actions },
      guards: { ...guards, ...implementations.guards },
      actors: { ...actors, ...implementations.actors },
      delays: { ...delays, ...implementations.delays },
    })
  }

  getStateNodeById(id: string): StateNode {
    const node = this.idMap.get(id) ?? this.#getByIdAndPath(id)
    if (!node) throw new Error(`Child state node '#${id}' does not exist on machine '${this.id}'`)
    return node
  }

  /** `'player.volume.muted'` may be id `player` plus the path `volume.muted`. */
  #getByIdAndPath(idAndPath: string): StateNode | undefined {
    const parts = idAndPath.split('.')
    for (let i = parts.length - 1; i > 0; i--) {
      const node = this.idMap.get(parts.slice(0, i).join('.'))
      if (node) return node.getStateNodeByPath(parts.slice(i).join('.'))
    }
    return undefined
  }

  /**
   * The context comes first (it may depend on `input`), then the machine
   * "takes the initial transition": it enters the initial states, runs their
   * entry actions, and settles (eventless transitions, raised events).
   */
  getInitialSnapshot(scope: ActorScope, input: TInput): MachineSnapshot<TContext, TEvent, TOutput> {
    const initEvent = { type: 'xstate.init', input }
    const internalQueue: AnyEventObject[] = []
    const { spawn, children } = createChildSpawner(scope, this, initEvent)
    const context =
      typeof this.config.context === 'function'
        ? (this.config.context as (args: { input: TInput; self: AnyActorRef; spawn: typeof spawn }) => TContext)({ input, self: scope.self, spawn })
        : (this.config.context ?? ({} as TContext))

    const preInitial = createMachineSnapshot({
      machine: this,
      _nodes: [],
      context,
      children,
      historyValue: {},
      status: 'active',
    })
    const [afterEntry] = initialMicrostep(this.root, preInitial, scope, initEvent, internalQueue)
    return macrostep(afterEntry, initEvent, scope, internalQueue).snapshot as MachineSnapshot<TContext, TEvent, TOutput>
  }

  transition(snapshot: MachineSnapshot<TContext, TEvent, TOutput>, event: TEvent, scope: ActorScope): MachineSnapshot<TContext, TEvent, TOutput> {
    return macrostep(snapshot, event as AnyEventObject, scope, []).snapshot as MachineSnapshot<TContext, TEvent, TOutput>
  }

  /** The transitions an event would take now (empty if it would be ignored). */
  getTransitionData(snapshot: MachineSnapshot<TContext, TEvent, TOutput>, event: AnyEventObject): TransitionDefinition[] {
    return selectTransitions(event, snapshot)
  }

  /** A snapshot in a given state, without running anything: for tests and restoring. */
  resolveState(config: { value: StateValue; context?: TContext }): MachineSnapshot<TContext, TEvent, TOutput> {
    return createMachineSnapshot({
      machine: this,
      _nodes: getAllStateNodesFromValue(this.root, toStateValue(config.value)),
      context: config.context ?? ({} as TContext),
      children: {},
      historyValue: {},
      status: 'active',
    }) as MachineSnapshot<TContext, TEvent, TOutput>
  }
}

export function createMachine<TContext extends MachineContext = MachineContext, TEvent extends EventObject = AnyEventObject, TInput = any, TOutput = unknown>(
  config: MachineConfig<TContext, TEvent, TInput, TOutput>,
  implementations?: Partial<MachineImplementations>,
): StateMachine<TContext, TEvent, TInput, TOutput> {
  return new StateMachine(config, implementations)
}

/**
 * Declares the types and implementations first, then the chart. With the
 * types fixed up front, every callback in the config is typed, and named
 * actions and guards can be referred to by name.
 */
export function setup<TContext extends MachineContext = MachineContext, TEvent extends EventObject = AnyEventObject, TInput = any, TOutput = unknown>(
  options: Partial<MachineImplementations> & {
    types?: { context?: TContext; events?: TEvent; input?: TInput; output?: TOutput }
  },
) {
  const { types: _types, ...implementations } = options
  return {
    createMachine: (config: MachineConfig<TContext, TEvent, TInput, TOutput>) => new StateMachine(config, implementations),
  }
}
