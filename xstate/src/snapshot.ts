/**
 * The machine snapshot: an immutable picture of a machine at rest.
 *
 * It holds the active state nodes, the context, the children, and what
 * each history state remembers. Everything else is derived: `value` is the
 * active nodes written as a tree (`{ checkout: 'payment' }`), `tags` is the
 * union of their tags. A transition never changes a snapshot; it returns a
 * new one. That is what makes `transition(machine, snapshot, event)` a pure
 * function you can test without timers or actors.
 */
import type { StateMachine } from './machine.ts'
import type { StateNode } from './state-node.ts'
import type { AnyActorRef, AnyEventObject, HistoryValue, MachineSnapshot, StateValue } from './types.ts'

interface SnapshotFields {
  machine: StateMachine<any, any, any, any>
  _nodes: StateNode[]
  context: any
  children: Record<string, AnyActorRef>
  historyValue: HistoryValue
  status: MachineSnapshot['status']
  output?: unknown
  error?: unknown
}

export function createMachineSnapshot(fields: SnapshotFields): MachineSnapshot {
  const nodes = [...fields._nodes].sort((a, b) => a.order - b.order)
  const snapshot: MachineSnapshot = {
    ...fields,
    _nodes: nodes,
    value: getStateValue(fields.machine.root, nodes),
    tags: new Set(nodes.flatMap((node) => node.tags)),
    matches(value) {
      return matchesState(toStateValue(value), snapshot.value)
    },
    hasTag(tag) {
      return snapshot.tags.has(tag)
    },
    can(event) {
      const transitions = fields.machine.getTransitionData(snapshot, event as AnyEventObject)
      return transitions.some((t) => t.target !== undefined || t.actions.length > 0)
    },
    getMeta() {
      return Object.fromEntries(nodes.filter((node) => node.meta !== undefined).map((node) => [node.id, node.meta!]))
    },
    toJSON() {
      const { value, context, status, output, error } = snapshot
      return { value, context, status, ...(output !== undefined && { output }), ...(error !== undefined && { error }) }
    },
  }
  return snapshot
}

export function cloneMachineSnapshot(snapshot: MachineSnapshot, patch: Partial<SnapshotFields>): MachineSnapshot {
  const { machine, _nodes, context, children, historyValue, status, output, error } = snapshot
  return createMachineSnapshot({ machine, _nodes, context, children, historyValue, status, output, error, ...patch })
}

/**
 * The active nodes as a tree. An atomic child is written as a string, a
 * compound or parallel one as an object:
 *
 *   { player: { playback: 'playing', volume: 'muted' } }
 */
export function getStateValue(node: StateNode, activeNodes: readonly StateNode[]): StateValue {
  const activeChildren = Object.values(node.states).filter((child) => activeNodes.includes(child))
  if (node.type === 'compound' && activeChildren.length === 1 && activeChildren[0]!.type !== 'compound' && activeChildren[0]!.type !== 'parallel') {
    return activeChildren[0]!.key
  }
  const value: Record<string, StateValue> = {}
  for (const child of activeChildren) {
    value[child.key] = child.type === 'compound' || child.type === 'parallel' ? getStateValue(child, activeNodes) : {}
  }
  return value
}

/**
 * Does `child` (the current value) lie inside `parent`? `'checkout'`
 * matches `{ checkout: 'payment' }`; `{ checkout: 'payment' }` does not
 * match `{ checkout: 'cart' }`.
 */
export function matchesState(parent: StateValue, child: StateValue): boolean {
  if (typeof parent === 'string') {
    if (typeof child === 'string') return parent === child
    return parent in child
  }
  if (typeof child === 'string') return false
  return Object.keys(parent).every((key) => key in child && matchesState(parent[key]!, child[key]!))
}

/** `'a.b'` → `{ a: 'b' }`, the form used by `matches` and `stateIn`. */
export function toStateValue(value: StateValue): StateValue {
  if (typeof value !== 'string') return value
  const keys = value.split('.')
  return keys.reduceRight<StateValue>((acc, key) => (acc === '' ? key : { [key]: acc }), '')
}

/** The state nodes for a (possibly partial) value, filling in initial states and parallel regions. */
export function getAllStateNodesFromValue(root: StateNode, value: StateValue): StateNode[] {
  const nodes = [root]
  const visit = (node: StateNode, value: StateValue | undefined) => {
    if (node.type === 'compound') {
      const key = value === undefined ? node.initial!.target![0]!.key : typeof value === 'string' ? value : Object.keys(value)[0]!
      const child = node.states[key]
      if (!child) throw new Error(`Child state '${key}' does not exist on '${node.id}'`)
      nodes.push(child)
      visit(child, typeof value === 'object' ? value[key] : undefined)
    } else if (node.type === 'parallel') {
      for (const child of Object.values(node.states).filter((c) => c.type !== 'history')) {
        nodes.push(child)
        visit(child, typeof value === 'object' ? value[child.key] : undefined)
      }
    }
  }
  visit(root, value)
  return nodes
}
