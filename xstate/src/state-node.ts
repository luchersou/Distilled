/**
 * StateNode: one node of the statechart, built once from the config.
 *
 * A statechart is a tree. Each node is one of five kinds:
 *
 *   atomic    no children                       'idle'
 *   compound  exactly one child active at once  checkout: { cart | payment | done }
 *   parallel  every child active at once       player: { playback, volume }
 *   final     reaching it completes the parent  done
 *   history   a pseudo-state: "go back to the child that was active last"
 *
 * The *configuration* of a running machine is the set of active nodes: an
 * atomic node and all its ancestors, with every region of each active
 * parallel node filled in.
 *
 * This file turns the config into ready-to-use pieces: normalized
 * transitions with resolved targets, `after` turned into entry/exit actions,
 * `onDone` and `invoke.onDone` turned into transitions on internal events.
 * Node order (document order, parents first) decides the order in which
 * states are entered and exited.
 */
import { cancel, raise, spawnChild, stopChild } from './actions.ts'
import { evaluateGuard } from './guards.ts'
import type { StateMachine } from './machine.ts'
import type {
  Action,
  AnyEventObject,
  AnyMachineSnapshot,
  Guard,
  InvokeConfig,
  StateNodeConfig,
  TransitionConfig,
  TransitionConfigOrTarget,
} from './types.ts'

export interface TransitionDefinition {
  source: StateNode
  /** Undefined for a targetless transition: actions only, no state is exited. */
  target: StateNode[] | undefined
  actions: Action<any, any>[]
  guard: Guard<any, any> | undefined
  reenter: boolean
  eventType: string
}

export interface InvokeDefinition {
  id: string
  systemId: string | undefined
  src: InvokeConfig<any, any>['src']
  input: InvokeConfig<any, any>['input']
  syncSnapshot: boolean
}

type AnyStateNodeConfig = StateNodeConfig<any, any>

export class StateNode {
  readonly key: string
  readonly id: string
  readonly path: string[]
  readonly parent: StateNode | undefined
  readonly machine: StateMachine<any, any, any, any>
  readonly config: AnyStateNodeConfig
  readonly type: 'atomic' | 'compound' | 'parallel' | 'final' | 'history'
  readonly states: Record<string, StateNode> = {}
  /** Position in document order: parents before children, siblings in config order. */
  readonly order: number
  readonly history: 'shallow' | 'deep' | false
  readonly entry: Action<any, any>[]
  readonly exit: Action<any, any>[]
  readonly invoke: InvokeDefinition[]
  readonly tags: string[]
  readonly meta: Record<string, unknown> | undefined

  // Filled in by `initialize()`, once every node exists and targets can be resolved.
  transitions = new Map<string, TransitionDefinition[]>()
  always: TransitionDefinition[] = []
  initial: TransitionDefinition | undefined

  constructor(config: AnyStateNodeConfig, options: { key: string; parent?: StateNode; machine: StateMachine<any, any, any, any> }) {
    this.config = config
    this.key = options.key
    this.parent = options.parent
    this.machine = options.machine
    this.path = this.parent ? [...this.parent.path, this.key] : []
    this.id = config.id ?? [this.machine.id, ...this.path].join('.')
    this.order = this.machine.idMap.size
    this.machine.idMap.set(this.id, this)

    this.type =
      config.type ?? (config.states && Object.keys(config.states).length > 0 ? 'compound' : config.history ? 'history' : 'atomic')
    this.history = this.type === 'history' ? (config.history ?? 'shallow') : false
    this.entry = toArray(config.entry)
    this.exit = toArray(config.exit)
    this.tags = toArray(config.tags)
    this.meta = config.meta

    // Invoked actors live exactly as long as the state: started on entry, stopped on exit.
    this.invoke = toArray(config.invoke).map((invoke, i) => ({
      id: invoke.id ?? `${i}.${this.id}`,
      systemId: invoke.systemId,
      src: invoke.src,
      input: invoke.input,
      syncSnapshot: invoke.onSnapshot !== undefined,
    }))

    for (const [key, childConfig] of Object.entries(config.states ?? {})) {
      this.states[key] = new StateNode(childConfig, { key, parent: this, machine: this.machine })
    }
  }

  /** Second pass: transitions can now point at any node of the machine. */
  initialize(): void {
    const on = (this.config.on ?? {}) as Record<string, TransitionConfigOrTarget<any, any>>
    for (const [eventType, transitions] of Object.entries(on)) {
      this.#addTransitions(eventType, transitions)
    }

    if (this.config.onDone !== undefined) this.#addTransitions(`xstate.done.state.${this.id}`, this.config.onDone)
    toArray(this.config.invoke).forEach((invoke, i) => {
      const { id } = this.invoke[i]!
      if (invoke.onDone !== undefined) this.#addTransitions(`xstate.done.actor.${id}`, invoke.onDone)
      if (invoke.onError !== undefined) this.#addTransitions(`xstate.error.actor.${id}`, invoke.onError)
      if (invoke.onSnapshot !== undefined) this.#addTransitions(`xstate.snapshot.${id}`, invoke.onSnapshot)
    })

    // `after: { 1000: 'next' }` is sugar: on entry, raise an event 1 s later;
    // on exit, cancel it; and take a normal transition on that event.
    for (const [delay, transitions] of Object.entries(this.config.after ?? {})) {
      const eventType = `xstate.after.${delay}.${this.id}`
      const resolvedDelay = Number.isNaN(Number(delay)) ? delay : Number(delay)
      this.entry.push(raise({ type: eventType }, { id: eventType, delay: resolvedDelay }))
      this.exit.push(cancel(eventType))
      this.#addTransitions(eventType, transitions)
    }

    this.always = toTransitionConfigs(this.config.always).map((config) => this.#formatTransition('', config))

    // Starting and stopping invoked actors are just more entry and exit actions.
    for (const invoke of this.invoke) {
      this.entry.push(spawnChild(invoke.src, invoke))
      this.exit.push(stopChild(invoke.id))
    }

    if (this.type === 'compound') {
      const initialKey = this.config.initial
      if (initialKey === undefined) throw new Error(`No initial state specified for compound state node "#${this.id}".`)
      const initialNode = this.states[initialKey]
      if (!initialNode) throw new Error(`Initial state node "${initialKey}" not found on parent state node #${this.id}`)
      this.initial = { source: this, target: [initialNode], actions: [], guard: undefined, reenter: false, eventType: '' }
    }

    for (const child of Object.values(this.states)) child.initialize()
  }

  #addTransitions(eventType: string, transitions: TransitionConfigOrTarget<any, any>): void {
    const list = this.transitions.get(eventType) ?? []
    list.push(...toTransitionConfigs(transitions).map((config) => this.#formatTransition(eventType, config)))
    this.transitions.set(eventType, list)
  }

  #formatTransition(eventType: string, config: TransitionConfig<any, any>): TransitionDefinition {
    return {
      source: this,
      target: config.target === undefined ? undefined : toArray(config.target).map((target) => this.#resolveTarget(target)),
      actions: toArray(config.actions),
      guard: config.guard,
      reenter: config.reenter ?? false,
      eventType,
    }
  }

  /**
   * `'#id'` is any node by id, `'.child'` is a child of this node, and a
   * plain name is a sibling, which is the usual case: `on: { NEXT: 'payment' }`.
   */
  #resolveTarget(target: string): StateNode {
    if (target.startsWith('#')) return this.machine.getStateNodeById(target.slice(1))
    if (target.startsWith('.')) return this.getStateNodeByPath(target.slice(1))
    if (!this.parent) return this.getStateNodeByPath(target)
    return this.parent.getStateNodeByPath(target)
  }

  getStateNodeByPath(path: string): StateNode {
    let node: StateNode = this
    for (const key of path.split('.')) {
      const child: StateNode | undefined = node.states[key]
      if (!child) throw new Error(`Child state '${key}' does not exist on '${node.id}'`)
      node = child
    }
    return node
  }

  /** A history node's default: its `target`, else the parent's initial state, or every region of a parallel parent. */
  historyDefaultTarget(): StateNode[] {
    const parent = this.parent!
    if (this.config.target !== undefined) return [parent.getStateNodeByPath(this.config.target)]
    if (parent.type === 'parallel') return Object.values(parent.states).filter((child) => child.type !== 'history')
    return parent.initial!.target!
  }

  /**
   * The transitions this node offers for an event, the first one whose guard
   * passes. Exact descriptors win over partial wildcards (`mouse.*`), which
   * win over `*`.
   */
  next(snapshot: AnyMachineSnapshot, event: AnyEventObject): TransitionDefinition[] | undefined {
    for (const candidate of this.candidates(event.type)) {
      if (candidate.guard === undefined || evaluateGuard(candidate.guard, snapshot.context, event, snapshot)) {
        return [candidate]
      }
    }
    return undefined
  }

  candidates(eventType: string): TransitionDefinition[] {
    const descriptors = [...this.transitions.keys()].filter((descriptor) => matchesEventDescriptor(eventType, descriptor))
    descriptors.sort((a, b) => descriptorRank(b) - descriptorRank(a))
    return descriptors.flatMap((descriptor) => this.transitions.get(descriptor)!)
  }

  /** Every event type this node (not its ancestors) has transitions for. */
  get ownEvents(): string[] {
    return [...this.transitions.keys()]
  }
}

function matchesEventDescriptor(eventType: string, descriptor: string): boolean {
  if (descriptor === eventType || descriptor === '*') return true
  if (!descriptor.endsWith('.*')) return false
  return eventType.startsWith(descriptor.slice(0, -1))
}

/** Exact first, then longer partial descriptors, then the wildcard. */
function descriptorRank(descriptor: string): number {
  if (descriptor === '*') return 0
  if (descriptor.endsWith('.*')) return descriptor.length
  return Infinity
}

function toTransitionConfigs(value: TransitionConfigOrTarget<any, any>): TransitionConfig<any, any>[] {
  return toArray(value).map((item) => (typeof item === 'string' ? { target: item } : item))
}

export function toArray<T>(value: T | readonly T[] | undefined): T[] {
  if (value === undefined) return []
  return Array.isArray(value) ? [...value] : [value as T]
}
