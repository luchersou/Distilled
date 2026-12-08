/**
 * The algorithm: how a statechart reacts to an event.
 *
 * XState follows the SCXML algorithm of the W3C
 * (https://www.w3.org/TR/scxml/#AlgorithmforSCXMLInterpretation), and so
 * does this file, function by function. In words:
 *
 *   macrostep(event)        everything one external event causes
 *     microstep(event)      take the transitions the event enables
 *     loop:
 *       eventless (`always`) transitions enabled? take them   → microstep
 *       else an internal event (raised, done.state)? take it  → microstep
 *       else stop: the machine is at rest
 *
 *   microstep(transitions)
 *     1. exit states    deepest first; record history; run exit actions
 *     2. transition actions, in document order
 *     3. enter states   outermost first; run entry actions;
 *                       entering a final state raises a done event
 *
 * Which states are exited and entered is decided by the transition's
 * *domain*: the smallest compound state that contains both the source and
 * the targets. Everything active below the domain is exited; the path from
 * the domain down to the targets (plus initial states) is entered.
 *
 * The external event is handled completely, including every event it raises,
 * before the next external event is looked at. That is *run-to-completion*:
 * nothing from outside can observe the machine halfway through.
 *
 * In the original this is `stateUtils.ts`; the names below match it.
 */
import { stopChild } from './actions.ts'
import { evaluateGuard } from './guards.ts'
import { cloneMachineSnapshot } from './snapshot.ts'
import type { StateNode, TransitionDefinition } from './state-node.ts'
import type {
  Action,
  ActorScope,
  AnyEventObject,
  AnyMachineSnapshot,
  BuiltinAction,
  ExecutableAction,
  HistoryValue,
} from './types.ts'

export type Microstep = [snapshot: AnyMachineSnapshot, actions: ExecutableAction[]]

// ── Tree helpers ──────────────────────────────────────────────────────

export function isAtomic(node: StateNode): boolean {
  return node.type === 'atomic' || node.type === 'final'
}

function isHistory(node: StateNode): boolean {
  return node.type === 'history'
}

/** Ancestors of `node`, nearest first, stopping before `toNode`. */
export function getProperAncestors(node: StateNode, toNode: StateNode | undefined): StateNode[] {
  const ancestors: StateNode[] = []
  for (let parent = node.parent; parent && parent !== toNode; parent = parent.parent) ancestors.push(parent)
  return ancestors
}

export function isDescendant(child: StateNode, parent: StateNode): boolean {
  for (let node = child.parent; node; node = node.parent) if (node === parent) return true
  return false
}

function children(node: StateNode): StateNode[] {
  return Object.values(node.states).filter((child) => !isHistory(child))
}

/** Is `node` done? A compound node is when its active child is final; a parallel node when all regions are. */
export function isInFinalState(active: Set<StateNode>, node: StateNode): boolean {
  if (node.type === 'compound') return children(node).some((c) => c.type === 'final' && active.has(c))
  if (node.type === 'parallel') return children(node).every((c) => isInFinalState(active, c))
  return node.type === 'final'
}

// ── Selecting transitions ─────────────────────────────────────────────

/**
 * For each active atomic state, in document order, look for an enabled
 * transition on the state itself, then on its ancestors: the innermost
 * state that handles the event wins. In a parallel state each region may
 * contribute a transition, so one event can move several regions at once.
 */
export function selectTransitions(event: AnyEventObject, snapshot: AnyMachineSnapshot): TransitionDefinition[] {
  const enabled = new Set<TransitionDefinition>()
  for (const atomic of snapshot._nodes.filter(isAtomic)) {
    for (const node of [atomic, ...getProperAncestors(atomic, undefined)]) {
      const next = node.next(snapshot, event)
      if (next) {
        next.forEach((t) => enabled.add(t))
        break
      }
    }
  }
  return removeConflictingTransitions([...enabled], new Set(snapshot._nodes), snapshot.historyValue)
}

function selectEventlessTransitions(snapshot: AnyMachineSnapshot, event: AnyEventObject): TransitionDefinition[] {
  const enabled = new Set<TransitionDefinition>()
  for (const atomic of snapshot._nodes.filter(isAtomic)) {
    loop: for (const node of [atomic, ...getProperAncestors(atomic, undefined)]) {
      for (const transition of node.always) {
        if (transition.guard === undefined || evaluateGuard(transition.guard, snapshot.context, event, snapshot)) {
          enabled.add(transition)
          break loop
        }
      }
    }
  }
  return removeConflictingTransitions([...enabled], new Set(snapshot._nodes), snapshot.historyValue)
}

/**
 * Two transitions conflict when they would exit a common state. The one
 * from the deeper source wins; between unrelated sources, the first one
 * (document order) wins.
 */
function removeConflictingTransitions(
  transitions: TransitionDefinition[],
  active: Set<StateNode>,
  historyValue: HistoryValue,
): TransitionDefinition[] {
  const filtered = new Set<TransitionDefinition>()
  for (const t1 of transitions) {
    let preempted = false
    const toRemove = new Set<TransitionDefinition>()
    for (const t2 of filtered) {
      const exit1 = computeExitSet([t1], active, historyValue)
      const exit2 = computeExitSet([t2], active, historyValue)
      if (exit1.some((node) => exit2.includes(node))) {
        if (isDescendant(t1.source, t2.source)) toRemove.add(t2)
        else {
          preempted = true
          break
        }
      }
    }
    if (!preempted) {
      for (const t of toRemove) filtered.delete(t)
      filtered.add(t1)
    }
  }
  return [...filtered]
}

// ── Domains, exit and entry sets ─────────────────────────────────────

/** The real targets: a history state stands for what it remembers (or its default). */
function getEffectiveTargetStates(transition: Pick<TransitionDefinition, 'target'>, historyValue: HistoryValue): StateNode[] {
  const targets = new Set<StateNode>()
  for (const target of transition.target ?? []) {
    if (!isHistory(target)) targets.add(target)
    else if (historyValue[target.id]) historyValue[target.id]!.forEach((node) => targets.add(node))
    else getEffectiveTargetStates({ target: target.historyDefaultTarget() }, historyValue).forEach((n) => targets.add(n))
  }
  return [...targets]
}

function findLeastCommonAncestor(nodes: StateNode[]): StateNode | undefined {
  const [head, ...tail] = nodes
  for (const ancestor of getProperAncestors(head!, undefined)) {
    if (tail.every((node) => isDescendant(node, ancestor))) return ancestor
  }
  return undefined
}

/**
 * The state that contains the whole transition. A transition from a state to
 * its own descendant does not leave the source (unless `reenter`), so the
 * domain is the source itself; otherwise it is the least common ancestor.
 */
function getTransitionDomain(transition: TransitionDefinition, historyValue: HistoryValue): StateNode | undefined {
  const targets = getEffectiveTargetStates(transition, historyValue)
  if (!transition.reenter && targets.every((t) => t === transition.source || isDescendant(t, transition.source))) {
    return transition.source
  }
  const lca = findLeastCommonAncestor([...targets, transition.source])
  if (lca) return lca
  if (transition.reenter) return undefined // re-entering the root
  return transition.source.machine.root
}

function computeExitSet(transitions: TransitionDefinition[], active: Set<StateNode>, historyValue: HistoryValue): StateNode[] {
  const toExit = new Set<StateNode>()
  for (const t of transitions) {
    if (!t.target?.length) continue // targetless: exits nothing
    const domain = getTransitionDomain(t, historyValue)
    if (t.reenter && t.source === domain) toExit.add(domain)
    for (const node of active) {
      if (domain === undefined || isDescendant(node, domain)) toExit.add(node)
    }
  }
  return [...toExit]
}

function computeEntrySet(
  transitions: TransitionDefinition[],
  historyValue: HistoryValue,
  statesForDefaultEntry: Set<StateNode>,
  toEnter: Set<StateNode>,
): void {
  for (const t of transitions) {
    const domain = getTransitionDomain(t, historyValue)
    for (const target of t.target ?? []) {
      if (!isHistory(target) && (t.source !== target || t.source !== domain || t.reenter)) {
        toEnter.add(target)
        statesForDefaultEntry.add(target)
      }
      addDescendantStatesToEnter(target, historyValue, statesForDefaultEntry, toEnter)
    }
    for (const target of getEffectiveTargetStates(t, historyValue)) {
      const ancestors = getProperAncestors(target, domain)
      if (domain?.type === 'parallel') ancestors.push(domain)
      addAncestorStatesToEnter(toEnter, historyValue, statesForDefaultEntry, ancestors, !t.source.parent && t.reenter ? undefined : domain)
    }
  }
}

/** Entering a state means entering its default descendants too: initial children, every region, or remembered history. */
function addDescendantStatesToEnter(
  node: StateNode,
  historyValue: HistoryValue,
  statesForDefaultEntry: Set<StateNode>,
  toEnter: Set<StateNode>,
): void {
  if (isHistory(node)) {
    const remembered = historyValue[node.id] ?? node.historyDefaultTarget()
    for (const s of remembered) {
      toEnter.add(s)
      addDescendantStatesToEnter(s, historyValue, statesForDefaultEntry, toEnter)
    }
    for (const s of remembered) addProperAncestorStatesToEnter(s, node.parent, toEnter, historyValue, statesForDefaultEntry)
  } else if (node.type === 'compound') {
    const [initial] = node.initial!.target!
    if (!isHistory(initial!)) {
      toEnter.add(initial!)
      statesForDefaultEntry.add(initial!)
    }
    addDescendantStatesToEnter(initial!, historyValue, statesForDefaultEntry, toEnter)
    addProperAncestorStatesToEnter(initial!, node, toEnter, historyValue, statesForDefaultEntry)
  } else if (node.type === 'parallel') {
    for (const child of children(node)) {
      if (![...toEnter].some((s) => isDescendant(s, child))) {
        toEnter.add(child)
        statesForDefaultEntry.add(child)
        addDescendantStatesToEnter(child, historyValue, statesForDefaultEntry, toEnter)
      }
    }
  }
}

function addAncestorStatesToEnter(
  toEnter: Set<StateNode>,
  historyValue: HistoryValue,
  statesForDefaultEntry: Set<StateNode>,
  ancestors: StateNode[],
  reentrancyDomain?: StateNode,
): void {
  for (const ancestor of ancestors) {
    if (!reentrancyDomain || isDescendant(ancestor, reentrancyDomain)) toEnter.add(ancestor)
    if (ancestor.type === 'parallel') {
      for (const child of children(ancestor)) {
        if (![...toEnter].some((s) => isDescendant(s, child))) {
          toEnter.add(child)
          addDescendantStatesToEnter(child, historyValue, statesForDefaultEntry, toEnter)
        }
      }
    }
  }
}

function addProperAncestorStatesToEnter(
  node: StateNode,
  toNode: StateNode | undefined,
  toEnter: Set<StateNode>,
  historyValue: HistoryValue,
  statesForDefaultEntry: Set<StateNode>,
): void {
  addAncestorStatesToEnter(toEnter, historyValue, statesForDefaultEntry, getProperAncestors(node, toNode))
}

// ── Microstep ─────────────────────────────────────────────────────────

export function initialMicrostep(
  root: StateNode,
  preInitial: AnyMachineSnapshot,
  scope: ActorScope,
  initEvent: AnyEventObject,
  internalQueue: AnyEventObject[],
): Microstep {
  // A transition from "outside" into the root and all its initial descendants.
  const targets = new Set<StateNode>()
  const collect = (node: StateNode) => {
    targets.add(node)
    if (node.type === 'compound') collect(node.initial!.target![0]!)
    else if (node.type === 'parallel') children(node).forEach(collect)
  }
  collect(root)
  const transition: TransitionDefinition = { source: root, target: [...targets], actions: [], guard: undefined, reenter: true, eventType: '' }
  return microstep([transition], preInitial, scope, initEvent, true, internalQueue)
}

function microstep(
  transitions: TransitionDefinition[],
  current: AnyMachineSnapshot,
  scope: ActorScope,
  event: AnyEventObject,
  isInitial: boolean,
  internalQueue: AnyEventObject[],
): Microstep {
  const actions: ExecutableAction[] = []
  if (transitions.length === 0) return [current, actions]

  const executor = scope.actionExecutor
  scope.actionExecutor = (action) => {
    actions.push(action)
    executor(action)
  }
  try {
    const active = new Set(current._nodes)
    let historyValue = current.historyValue
    const filtered = removeConflictingTransitions(transitions, active, historyValue)
    let next = current

    if (!isInitial) [next, historyValue] = exitStates(next, event, scope, filtered, active, historyValue, internalQueue)
    next = resolveActionsAndContext(next, event, scope, filtered.flatMap((t) => t.actions), internalQueue)
    next = enterStates(next, event, scope, filtered, active, internalQueue, historyValue, isInitial)

    // A machine that is done runs the exit actions of everything still active.
    if (next.status === 'done') {
      const exits = [...active].sort((a, b) => b.order - a.order).flatMap((node) => node.exit)
      next = resolveActionsAndContext(next, event, scope, exits, internalQueue)
    }
    return [cloneMachineSnapshot(next, { _nodes: [...active], historyValue }), actions]
  } finally {
    scope.actionExecutor = executor
  }
}

function exitStates(
  current: AnyMachineSnapshot,
  event: AnyEventObject,
  scope: ActorScope,
  transitions: TransitionDefinition[],
  active: Set<StateNode>,
  historyValue: HistoryValue,
  internalQueue: AnyEventObject[],
): [AnyMachineSnapshot, HistoryValue] {
  let next = current
  const toExit = computeExitSet(transitions, active, historyValue).sort((a, b) => b.order - a.order)

  // Before leaving, each history state remembers what was active inside its parent.
  let changedHistory: HistoryValue | undefined
  for (const exiting of toExit) {
    for (const historyNode of Object.values(exiting.states).filter(isHistory)) {
      const remember =
        historyNode.history === 'deep'
          ? (node: StateNode) => isAtomic(node) && isDescendant(node, exiting)
          : (node: StateNode) => node.parent === exiting
      changedHistory ??= { ...historyValue }
      changedHistory[historyNode.id] = [...active].filter(remember)
    }
  }

  for (const node of toExit) {
    next = resolveActionsAndContext(next, event, scope, node.exit, internalQueue)
    active.delete(node)
  }
  return [next, changedHistory ?? historyValue]
}

function enterStates(
  current: AnyMachineSnapshot,
  event: AnyEventObject,
  scope: ActorScope,
  transitions: TransitionDefinition[],
  active: Set<StateNode>,
  internalQueue: AnyEventObject[],
  historyValue: HistoryValue,
  isInitial: boolean,
): AnyMachineSnapshot {
  let next = current
  const toEnter = new Set<StateNode>()
  const statesForDefaultEntry = new Set<StateNode>()
  computeEntrySet(transitions, historyValue, statesForDefaultEntry, toEnter)
  if (isInitial) statesForDefaultEntry.add(current.machine.root)

  const completed = new Set<StateNode>()
  for (const node of [...toEnter].sort((a, b) => a.order - b.order)) {
    active.add(node)
    next = resolveActionsAndContext(next, event, scope, node.entry, internalQueue)
    if (node.type !== 'final') continue

    // Entering a final state completes its parent: raise `xstate.done.state.<parent>`.
    const output = typeof node.config.output === 'function' ? node.config.output({ context: next.context, event }) : node.config.output
    const parent = node.parent
    let ancestor = parent?.type === 'parallel' ? parent : parent?.parent
    let completedNode = parent?.type === 'compound' ? parent : node
    if (parent?.type === 'compound') internalQueue.push({ type: `xstate.done.state.${parent.id}`, output })
    // ...and a parallel state is done when all its regions are.
    while (ancestor?.type === 'parallel' && !completed.has(ancestor) && isInFinalState(active, ancestor)) {
      completed.add(ancestor)
      internalQueue.push({ type: `xstate.done.state.${ancestor.id}`, output: undefined })
      completedNode = ancestor
      ancestor = ancestor.parent
    }
    if (ancestor) continue

    // Nothing above is left to complete: the machine is done, with its output.
    const doneEvent = { type: `xstate.done.state.${completedNode.id}`, output }
    next = cloneMachineSnapshot(next, { status: 'done', output: next.machine.config.output?.({ context: next.context, event: doneEvent }) })
  }
  return next
}

// ── Actions ───────────────────────────────────────────────────────────

/**
 * Walks a list of actions. Built-ins are resolved now (assign changes the
 * context for the actions after it); everything else becomes an executable
 * action handed to `scope.actionExecutor`.
 */
export function resolveActionsAndContext(
  current: AnyMachineSnapshot,
  event: AnyEventObject,
  scope: ActorScope,
  actions: Action<any, any>[],
  internalQueue: AnyEventObject[],
): AnyMachineSnapshot {
  let snapshot = current
  for (const action of actions) {
    const named = typeof action === 'string' ? { type: action, params: undefined } : action
    const implementation =
      typeof named === 'function' || 'resolve' in named ? named : snapshot.machine.implementations.actions[named.type]
    const args = { context: snapshot.context, event, self: scope.self, system: scope.system }
    const rawParams = typeof named === 'object' && 'params' in named ? named.params : undefined
    const params = typeof rawParams === 'function' ? rawParams({ context: snapshot.context, event }) : rawParams

    if (implementation === undefined || typeof implementation === 'function') {
      scope.actionExecutor({
        type: typeof named === 'function' ? named.name || '(anonymous)' : named.type,
        info: args,
        params,
        exec: implementation && (() => implementation(args, params)),
      })
      continue
    }

    const builtin = implementation as BuiltinAction
    const [nextSnapshot, resolvedParams, more] = builtin.resolve(scope, snapshot, args, params, { internalQueue })
    snapshot = nextSnapshot
    if (builtin.execute) {
      scope.actionExecutor({ type: builtin.type, info: args, params: resolvedParams, exec: () => builtin.execute!(scope, resolvedParams) })
    }
    if (more) snapshot = resolveActionsAndContext(snapshot, event, scope, more, internalQueue)
  }
  return snapshot
}

// ── Macrostep ─────────────────────────────────────────────────────────

export function macrostep(
  snapshot: AnyMachineSnapshot,
  event: AnyEventObject,
  scope: ActorScope,
  internalQueue: AnyEventObject[],
): { snapshot: AnyMachineSnapshot; microsteps: Microstep[] } {
  const microsteps: Microstep[] = []
  let next = snapshot

  if (event.type === 'xstate.stop') {
    next = cloneMachineSnapshot(stopChildren(next, event, scope), { status: 'stopped' })
    microsteps.push([next, []])
    return { snapshot: next, microsteps }
  }

  let nextEvent = event
  if (nextEvent.type !== 'xstate.init') {
    const transitions = selectTransitions(nextEvent, next)
    // A child failed and nobody handles it: the error takes the parent down too.
    if (nextEvent.type.startsWith('xstate.error.actor') && transitions.length === 0) {
      next = cloneMachineSnapshot(stopChildren(next, nextEvent, scope), { status: 'error', error: nextEvent.error })
      microsteps.push([next, []])
      return { snapshot: next, microsteps }
    }
    const step = microstep(transitions, next, scope, nextEvent, false, internalQueue)
    next = step[0]
    microsteps.push(step)
  }

  let checkEventless = true
  while (next.status === 'active') {
    let enabled: TransitionDefinition[] = checkEventless ? selectEventlessTransitions(next, nextEvent) : []
    const previous: AnyMachineSnapshot | undefined = enabled.length ? next : undefined
    if (!enabled.length) {
      if (!internalQueue.length) break
      nextEvent = internalQueue.shift()!
      enabled = selectTransitions(nextEvent, next)
    }
    const step = microstep(enabled, next, scope, nextEvent, false, internalQueue)
    next = step[0]
    // Re-check eventless transitions after anything changed.
    checkEventless = next !== previous
    microsteps.push(step)
  }

  if (next.status !== 'active') next = stopChildren(next, nextEvent, scope)
  return { snapshot: next, microsteps }
}

function stopChildren(snapshot: AnyMachineSnapshot, event: AnyEventObject, scope: ActorScope): AnyMachineSnapshot {
  return resolveActionsAndContext(snapshot, event, scope, Object.values(snapshot.children).map((child) => stopChild(child)), [])
}
