/**
 * Hooks: state that lives on a fiber, found again by call order.
 *
 *   function Counter() {
 *     const [n, setN] = useState(0)        hook 1 ─┐  fiber.memoizedState
 *     const ref = useRef(null)             hook 2  │  is a linked list of
 *     useEffect(() => {...}, [n])          hook 3 ─┘  hooks, in call order
 *
 * A component has no "this" to keep state on, so React keeps it on the
 * fiber, as a list. On the first render each hook call appends a node; on
 * later renders each call takes the next node. Nothing identifies a hook
 * but its position, which is why hooks cannot be called conditionally:
 * skipping one would hand every later call the wrong node.
 *
 * State updates go to a queue on the hook, a circular linked list
 * (`queue.pending` points at the last update, whose `next` is the first,
 * so appending is O(1)). The next render processes it, at that render's
 * lanes: an update in a lane this render does not cover is skipped and
 * kept, along with every update after it, and replayed later in order.
 * So a transition's update and an urgent one can be pending together, and
 * the final state is the same as if they had run in the order they came.
 *
 *   queue:  +1 (Transition)   ×2 (Sync)        start state 1
 *   Sync render:        skips +1, keeps ×2       shows 2   (1 × 2)
 *   Transition render:  replays +1 then ×2       shows 4   ((1 + 1) × 2)
 *
 * This file is a model of ReactFiberHooks.js.
 */
import {
  ReactSharedInternals,
  type BasicStateAction,
  type ContextLike,
  type Dispatch,
  type Dispatcher,
} from '../react/shared-internals.ts'
import { markWorkInProgressReceivedUpdate } from './begin-work.ts'
import { readContext } from './context.ts'
import { Passive, Update, type Fiber } from './fiber.ts'
import {
  includesBlockingLane,
  isSubsetOfLanes,
  mergeLanes,
  NoLane,
  NoLanes,
  removeLanes,
  SyncLane,
  type Lane,
  type Lanes,
} from './lanes.ts'
import {
  getCurrentUpdatePriority,
  markUpdateLaneFromFiberToRoot,
  requestUpdateLane,
  scheduleUpdateOnFiber,
  setCurrentUpdatePriority,
} from './work-loop.ts'

interface Update<S, A> {
  lane: Lane
  action: A
  /** setState computed the new state when it was called (see dispatchSetState). */
  hasEagerState: boolean
  eagerState: S | null
  next: Update<S, A>
}

interface UpdateQueue<S, A> {
  /** The last pending update; its `next` is the first. */
  pending: Update<S, A> | null
  dispatch: Dispatch<A> | null
  lastRenderedReducer: ((s: S, a: A) => S) | null
  lastRenderedState: S
}

export interface Hook {
  /** The value the component sees: state, [value, deps], a ref, an effect. */
  memoizedState: any
  /** The state before the first skipped update, and the updates from it on. */
  baseState: any
  baseQueue: Update<any, any> | null
  queue: any
  next: Hook | null
}

/** Effect tags (ReactHookEffectTags.js). HasEffect: the deps changed, run it this commit. */
export const HookHasEffect = 0b0001
export const HookLayout = 0b0100
export const HookPassive = 0b1000

/** Shared by every render of one effect: where the cleanup function is kept. */
interface EffectInstance {
  destroy: (() => void) | void
}

export interface Effect {
  tag: number
  inst: EffectInstance
  create: () => (() => void) | void
  deps: readonly unknown[] | null
  next: Effect
}

/** A function component's `fiber.updateQueue`: its effects, as a circular list. */
export interface FunctionComponentUpdateQueue {
  lastEffect: Effect | null
}

const RE_RENDER_LIMIT = 25

// The component being rendered, and where we are in its hook list.
let renderLanes: Lanes = NoLanes
let currentlyRenderingFiber: Fiber | null = null
let currentHook: Hook | null = null // in the current (on-screen) fiber's list
let workInProgressHook: Hook | null = null // in the new list being built
let didScheduleRenderPhaseUpdateDuringThisPass = false
let globalClientIdCounter = 0

/** Calls a function component with the right dispatcher, re-running it after render-phase updates. */
export function renderWithHooks<P>(
  current: Fiber | null,
  workInProgress: Fiber,
  Component: (props: P) => unknown,
  props: P,
  nextRenderLanes: Lanes,
): unknown {
  renderLanes = nextRenderLanes
  currentlyRenderingFiber = workInProgress
  workInProgress.memoizedState = null
  workInProgress.updateQueue = null
  workInProgress.lanes = NoLanes

  ReactSharedInternals.H =
    current === null || current.memoizedState === null ? HooksDispatcherOnMount : HooksDispatcherOnUpdate

  let children = Component(props)

  // setState called during render (to derive state from props): render
  // again right away, with the new state, before anything is committed.
  let numberOfReRenders = 0
  while (didScheduleRenderPhaseUpdateDuringThisPass) {
    didScheduleRenderPhaseUpdateDuringThisPass = false
    if (++numberOfReRenders >= RE_RENDER_LIMIT) {
      resetHooksAfterThrow()
      throw new Error('Too many re-renders. React limits the number of renders to prevent an infinite loop.')
    }
    currentHook = null
    workInProgressHook = null
    workInProgress.updateQueue = null
    ReactSharedInternals.H = HooksDispatcherOnRerender
    children = Component(props)
  }

  const didRenderTooFewHooks = currentHook !== null && currentHook.next !== null
  ReactSharedInternals.H = null
  renderLanes = NoLanes
  currentlyRenderingFiber = null
  currentHook = null
  workInProgressHook = null
  if (didRenderTooFewHooks) {
    throw new Error('Rendered fewer hooks than expected. This may be caused by an accidental early return statement.')
  }
  return children
}

/** The component rendered but nothing changed: keep the old effects, drop the lanes it handled. */
export function bailoutHooks(current: Fiber, workInProgress: Fiber, lanes: Lanes): void {
  workInProgress.updateQueue = current.updateQueue
  workInProgress.flags &= ~(Passive | Update)
  current.lanes = removeLanes(current.lanes, lanes)
}

/** After a component threw: leave no dispatcher behind, so hooks outside a render throw. */
export function resetHooksAfterThrow(): void {
  ReactSharedInternals.H = null
  currentlyRenderingFiber = null
  currentHook = null
  workInProgressHook = null
  didScheduleRenderPhaseUpdateDuringThisPass = false
}

function mountWorkInProgressHook(): Hook {
  const hook: Hook = { memoizedState: null, baseState: null, baseQueue: null, queue: null, next: null }
  if (workInProgressHook === null) currentlyRenderingFiber!.memoizedState = workInProgressHook = hook
  else workInProgressHook = workInProgressHook.next = hook
  return hook
}

/**
 * The next hook of an update: a copy of the current fiber's hook at the
 * same position. (During a re-render the list from the previous pass is
 * reused instead.)
 */
function updateWorkInProgressHook(): Hook {
  const fiber = currentlyRenderingFiber!
  const nextCurrentHook: Hook | null =
    currentHook === null ? (fiber.alternate?.memoizedState ?? null) : currentHook.next
  const nextWorkInProgressHook: Hook | null =
    workInProgressHook === null ? fiber.memoizedState : workInProgressHook.next

  if (nextWorkInProgressHook !== null) {
    workInProgressHook = nextWorkInProgressHook
    currentHook = nextCurrentHook
    return workInProgressHook
  }
  if (nextCurrentHook === null) throw new Error('Rendered more hooks than during the previous render.')
  currentHook = nextCurrentHook
  const newHook: Hook = {
    memoizedState: currentHook.memoizedState,
    baseState: currentHook.baseState,
    baseQueue: currentHook.baseQueue,
    queue: currentHook.queue,
    next: null,
  }
  if (workInProgressHook === null) fiber.memoizedState = workInProgressHook = newHook
  else workInProgressHook = workInProgressHook.next = newHook
  return workInProgressHook
}

// ─── useState / useReducer ───────────────────────────────────────────────

function basicStateReducer<S>(state: S, action: BasicStateAction<S>): S {
  return typeof action === 'function' ? (action as (prev: S) => S)(state) : action
}

function mountReducer<S, I, A>(reducer: (s: S, a: A) => S, initialArg: I, init?: (i: I) => S): [S, Dispatch<A>] {
  const hook = mountWorkInProgressHook()
  const initialState = init !== undefined ? init(initialArg) : (initialArg as unknown as S)
  hook.memoizedState = hook.baseState = initialState
  const queue: UpdateQueue<S, A> = {
    pending: null,
    dispatch: null,
    lastRenderedReducer: reducer,
    lastRenderedState: initialState,
  }
  hook.queue = queue
  // The fiber is bound now; the dispatch function is stable forever.
  const dispatch = (queue.dispatch = (dispatchReducerAction as Function).bind(null, currentlyRenderingFiber!, queue) as Dispatch<A>)
  return [hook.memoizedState, dispatch]
}

function mountState<S>(initialState: S | (() => S)): [S, Dispatch<BasicStateAction<S>>] {
  const hook = mountWorkInProgressHook()
  const state = typeof initialState === 'function' ? (initialState as () => S)() : initialState
  hook.memoizedState = hook.baseState = state
  const queue: UpdateQueue<S, BasicStateAction<S>> = {
    pending: null,
    dispatch: null,
    lastRenderedReducer: basicStateReducer,
    lastRenderedState: state,
  }
  hook.queue = queue
  const dispatch = (queue.dispatch = (dispatchSetState as Function).bind(null, currentlyRenderingFiber!, queue) as Dispatch<
    BasicStateAction<S>
  >)
  return [state, dispatch]
}

function updateReducer<S, A>(reducer: (s: S, a: A) => S): [S, Dispatch<A>] {
  const hook = updateWorkInProgressHook()
  const queue: UpdateQueue<S, A> = hook.queue
  queue.lastRenderedReducer = reducer
  const current = currentHook!

  // Move the new updates to the end of the base queue. Kept on the current
  // hook too, so they are not lost if this render is thrown away.
  let baseQueue = current.baseQueue
  const pendingQueue = queue.pending
  if (pendingQueue !== null) {
    if (baseQueue !== null) {
      const baseFirst = baseQueue.next
      const pendingFirst = pendingQueue.next
      baseQueue.next = pendingFirst
      pendingQueue.next = baseFirst
    }
    current.baseQueue = baseQueue = pendingQueue
    queue.pending = null
  }

  if (baseQueue === null) {
    hook.memoizedState = hook.baseState
  } else {
    const first = baseQueue.next
    let newState: S = hook.baseState
    let newBaseState = null as S | null
    let newBaseQueueFirst = null as Update<S, A> | null
    let newBaseQueueLast = null as Update<S, A> | null
    let update = first
    do {
      const updateLane = update.lane
      if (!isSubsetOfLanes(renderLanes, updateLane)) {
        // Not this render's lane: skip it, but keep it for a later render.
        const clone = { ...update, next: null as any }
        if (newBaseQueueLast === null) {
          newBaseQueueFirst = newBaseQueueLast = clone
          newBaseState = newState // the later render starts from here
        } else {
          newBaseQueueLast = newBaseQueueLast.next = clone
        }
        currentlyRenderingFiber!.lanes = mergeLanes(currentlyRenderingFiber!.lanes, updateLane)
      } else {
        if (newBaseQueueLast !== null) {
          // Applied now, but something before it was skipped: it must be
          // replayed after that one later. NoLane is in every render's lanes.
          newBaseQueueLast = newBaseQueueLast.next = { ...update, lane: NoLane, next: null as any }
        }
        newState = update.hasEagerState ? (update.eagerState as S) : reducer(newState, update.action)
      }
      update = update.next
    } while (update !== first)

    if (newBaseQueueLast === null) newBaseState = newState
    else newBaseQueueLast.next = newBaseQueueFirst!

    // Only a real change makes this render count: otherwise the fiber can
    // bail out and its children are not rendered again.
    if (!Object.is(newState, hook.memoizedState)) markWorkInProgressReceivedUpdate()
    hook.memoizedState = newState
    hook.baseState = newBaseState
    hook.baseQueue = newBaseQueueLast
    queue.lastRenderedState = newState
  }
  return [hook.memoizedState, queue.dispatch!]
}

function updateState<S>(_initialState: S | (() => S)): [S, Dispatch<BasicStateAction<S>>] {
  return updateReducer(basicStateReducer as (s: S, a: BasicStateAction<S>) => S)
}

/** A re-render after render-phase updates: apply them all, whatever their lane. */
function rerenderReducer<S, A>(reducer: (s: S, a: A) => S): [S, Dispatch<A>] {
  const hook = updateWorkInProgressHook()
  const queue: UpdateQueue<S, A> = hook.queue
  queue.lastRenderedReducer = reducer
  const lastRenderPhaseUpdate = queue.pending
  let newState: S = hook.memoizedState
  if (lastRenderPhaseUpdate !== null) {
    queue.pending = null
    const first = lastRenderPhaseUpdate.next
    let update = first
    do {
      newState = reducer(newState, update.action)
      update = update.next
    } while (update !== first)
    if (!Object.is(newState, hook.memoizedState)) markWorkInProgressReceivedUpdate()
    hook.memoizedState = newState
    if (hook.baseQueue === null) hook.baseState = newState
    queue.lastRenderedState = newState
  }
  return [newState, queue.dispatch!]
}

function rerenderState<S>(_initialState: S | (() => S)): [S, Dispatch<BasicStateAction<S>>] {
  return rerenderReducer(basicStateReducer as (s: S, a: BasicStateAction<S>) => S)
}

function isRenderPhaseUpdate(fiber: Fiber): boolean {
  return fiber === currentlyRenderingFiber || (fiber.alternate !== null && fiber.alternate === currentlyRenderingFiber)
}

function enqueueUpdate<S, A>(queue: UpdateQueue<S, A>, update: Update<S, A>): void {
  const pending = queue.pending
  if (pending === null) update.next = update // a circle of one
  else {
    update.next = pending.next
    pending.next = update
  }
  queue.pending = update
}

function dispatchReducerAction<S, A>(fiber: Fiber, queue: UpdateQueue<S, A>, action: A): void {
  const lane = requestUpdateLane(fiber)
  const update: Update<S, A> = { lane, action, hasEagerState: false, eagerState: null, next: null as any }
  if (isRenderPhaseUpdate(fiber)) {
    didScheduleRenderPhaseUpdateDuringThisPass = true
    enqueueUpdate(queue, update)
    return
  }
  enqueueUpdate(queue, update)
  const root = markUpdateLaneFromFiberToRoot(fiber, lane)
  if (root !== null) scheduleUpdateOnFiber(root, fiber, lane)
}

/**
 * setState. Like dispatchReducerAction, plus an "eager" shortcut: when the
 * fiber has no other pending update, the new state depends only on this
 * action, so it is computed now. If it equals the current state, nothing
 * is scheduled at all: `setCount(count)` does not re-render.
 */
function dispatchSetState<S>(fiber: Fiber, queue: UpdateQueue<S, BasicStateAction<S>>, action: BasicStateAction<S>): void {
  const lane = requestUpdateLane(fiber)
  dispatchSetStateInternal(fiber, queue, action, lane)
}

function dispatchSetStateInternal<S>(
  fiber: Fiber,
  queue: UpdateQueue<S, BasicStateAction<S>>,
  action: BasicStateAction<S>,
  lane: Lane,
): void {
  const update: Update<S, BasicStateAction<S>> = {
    lane,
    action,
    hasEagerState: false,
    eagerState: null,
    next: null as any,
  }
  if (isRenderPhaseUpdate(fiber)) {
    didScheduleRenderPhaseUpdateDuringThisPass = true
    enqueueUpdate(queue, update)
    return
  }
  const alternate = fiber.alternate
  if (fiber.lanes === NoLanes && (alternate === null || alternate.lanes === NoLanes)) {
    const currentState = queue.lastRenderedState
    const eagerState = queue.lastRenderedReducer!(currentState, action)
    update.hasEagerState = true
    update.eagerState = eagerState
    if (Object.is(eagerState, currentState)) {
      // Queued (so a later rebase sees it) but nothing is scheduled.
      enqueueUpdate(queue, update)
      return
    }
  }
  enqueueUpdate(queue, update)
  const root = markUpdateLaneFromFiberToRoot(fiber, lane)
  if (root !== null) scheduleUpdateOnFiber(root, fiber, lane)
}

// ─── Effects ─────────────────────────────────────────────────────────────

function pushEffect(tag: number, inst: EffectInstance, create: Effect['create'], deps: Effect['deps']): Effect {
  const effect = { tag, inst, create, deps, next: null as any } as Effect
  const fiber = currentlyRenderingFiber!
  let queue = fiber.updateQueue as FunctionComponentUpdateQueue | null
  if (queue === null) fiber.updateQueue = queue = { lastEffect: null }
  const lastEffect = queue.lastEffect
  if (lastEffect === null) queue.lastEffect = effect.next = effect
  else {
    effect.next = lastEffect.next
    lastEffect.next = effect
    queue.lastEffect = effect
  }
  return effect
}

function areHookInputsEqual(nextDeps: readonly unknown[], prevDeps: readonly unknown[] | null): boolean {
  if (prevDeps === null) return false
  for (let i = 0; i < prevDeps.length && i < nextDeps.length; i++) {
    if (!Object.is(nextDeps[i], prevDeps[i])) return false
  }
  return true
}

function mountEffectImpl(fiberFlags: number, hookFlags: number, create: Effect['create'], deps?: Effect['deps']): void {
  const hook = mountWorkInProgressHook()
  currentlyRenderingFiber!.flags |= fiberFlags
  hook.memoizedState = pushEffect(HookHasEffect | hookFlags, { destroy: undefined }, create, deps ?? null)
}

function updateEffectImpl(fiberFlags: number, hookFlags: number, create: Effect['create'], deps?: Effect['deps']): void {
  const hook = updateWorkInProgressHook()
  const nextDeps = deps ?? null
  const inst: EffectInstance = hook.memoizedState.inst
  if (currentHook !== null && nextDeps !== null) {
    const prevEffect: Effect = currentHook.memoizedState
    if (areHookInputsEqual(nextDeps, prevEffect.deps)) {
      // Same deps: listed (to keep the order) but without HasEffect, so the commit skips it.
      hook.memoizedState = pushEffect(hookFlags, inst, create, nextDeps)
      return
    }
  }
  currentlyRenderingFiber!.flags |= fiberFlags
  hook.memoizedState = pushEffect(HookHasEffect | hookFlags, inst, create, nextDeps)
}

const mountEffect = (create: Effect['create'], deps?: Effect['deps']) => mountEffectImpl(Passive, HookPassive, create, deps)
const updateEffect = (create: Effect['create'], deps?: Effect['deps']) => updateEffectImpl(Passive, HookPassive, create, deps)
const mountLayoutEffect = (create: Effect['create'], deps?: Effect['deps']) =>
  mountEffectImpl(Update, HookLayout, create, deps)
const updateLayoutEffect = (create: Effect['create'], deps?: Effect['deps']) =>
  updateEffectImpl(Update, HookLayout, create, deps)

// ─── useMemo, useCallback, useRef, useId ─────────────────────────────────

function mountMemo<T>(create: () => T, deps: readonly unknown[] | null): T {
  const hook = mountWorkInProgressHook()
  const value = create()
  hook.memoizedState = [value, deps]
  return value
}

function updateMemo<T>(create: () => T, deps: readonly unknown[] | null): T {
  const hook = updateWorkInProgressHook()
  const prev = hook.memoizedState as [T, readonly unknown[] | null]
  if (deps !== null && areHookInputsEqual(deps, prev[1])) return prev[0]
  const value = create()
  hook.memoizedState = [value, deps]
  return value
}

function mountCallback<T>(callback: T, deps: readonly unknown[] | null): T {
  mountWorkInProgressHook().memoizedState = [callback, deps]
  return callback
}

function updateCallback<T>(callback: T, deps: readonly unknown[] | null): T {
  const hook = updateWorkInProgressHook()
  const prev = hook.memoizedState as [T, readonly unknown[] | null]
  if (deps !== null && areHookInputsEqual(deps, prev[1])) return prev[0]
  hook.memoizedState = [callback, deps]
  return callback
}

function mountRef<T>(initialValue: T): { current: T } {
  const ref = { current: initialValue }
  mountWorkInProgressHook().memoizedState = ref
  return ref
}

function updateRef<T>(_initialValue: T): { current: T } {
  return updateWorkInProgressHook().memoizedState
}

function mountId(): string {
  const id = '_r_' + (globalClientIdCounter++).toString(32) + '_'
  mountWorkInProgressHook().memoizedState = id
  return id
}

function updateId(): string {
  return updateWorkInProgressHook().memoizedState
}

// ─── useTransition ───────────────────────────────────────────────────────

/**
 * Two updates: `isPending = true` at the current (urgent) priority, so the
 * spinner shows right away; then, inside the transition, the callback's
 * updates and `isPending = false`. The urgent render shows the old screen
 * with the spinner; the transition render shows the new screen without it.
 */
function startTransition(
  fiber: Fiber,
  queue: UpdateQueue<boolean, BasicStateAction<boolean>>,
  callback: () => void,
): void {
  const previousPriority = getCurrentUpdatePriority()
  const prevTransition = ReactSharedInternals.T
  try {
    ReactSharedInternals.T = null
    dispatchSetStateInternal(fiber, queue, true, requestUpdateLane(fiber))
    ReactSharedInternals.T = {}
    callback()
    dispatchSetStateInternal(fiber, queue, false, requestUpdateLane(fiber))
  } finally {
    setCurrentUpdatePriority(previousPriority)
    ReactSharedInternals.T = prevTransition
  }
}

function mountTransition(): [boolean, (callback: () => void) => void] {
  mountState(false) // isPending, a state hook like any other
  const queue = workInProgressHook!.queue
  const start = startTransition.bind(null, currentlyRenderingFiber!, queue)
  mountWorkInProgressHook().memoizedState = start
  return [false, start]
}

function updateTransition(): [boolean, (callback: () => void) => void] {
  const [isPending] = updateState(false)
  return [isPending, updateWorkInProgressHook().memoizedState]
}

function rerenderTransition(): [boolean, (callback: () => void) => void] {
  const [isPending] = rerenderState(false)
  return [isPending, updateWorkInProgressHook().memoizedState]
}

// ─── useSyncExternalStore ────────────────────────────────────────────────

interface StoreInstance<T> {
  value: T
  getSnapshot: () => T
}

/**
 * Reads a value that lives outside React. Two dangers, two answers:
 * - the store changes: the subscription (a passive effect) forces a re-render
 *   at SyncLane. A store update cannot be a time-sliced transition.
 * - tearing: during a time-sliced render the store may change between two
 *   components reading it, and the screen would mix old and new values. So
 *   a non-blocking render records each snapshot it read, and before
 *   committing the work loop reads them all again; if one changed, it
 *   renders again, synchronously this time (see checkStoreConsistency).
 */
function mountSyncExternalStore<T>(subscribe: (cb: () => void) => () => void, getSnapshot: () => T): T {
  const fiber = currentlyRenderingFiber!
  const hook = mountWorkInProgressHook()
  const nextSnapshot = getSnapshot()
  hook.memoizedState = nextSnapshot
  const inst: StoreInstance<T> = { value: nextSnapshot, getSnapshot }
  hook.queue = inst
  mountEffect(subscribeToStore.bind(null, fiber, inst, subscribe), [subscribe])
  fiber.flags |= Passive
  pushEffect(HookHasEffect | HookPassive, { destroy: undefined }, updateStoreInstance.bind(null, fiber, inst, nextSnapshot, getSnapshot), null)
  if (!includesBlockingLane(renderLanes)) pushStoreConsistencyCheck(getSnapshot, nextSnapshot)
  return nextSnapshot
}

function updateSyncExternalStore<T>(subscribe: (cb: () => void) => () => void, getSnapshot: () => T): T {
  const fiber = currentlyRenderingFiber!
  const hook = updateWorkInProgressHook()
  const nextSnapshot = getSnapshot()
  const snapshotChanged = !Object.is(hook.memoizedState, nextSnapshot)
  if (snapshotChanged) {
    hook.memoizedState = nextSnapshot
    markWorkInProgressReceivedUpdate()
  }
  const inst: StoreInstance<T> = hook.queue
  updateEffect(subscribeToStore.bind(null, fiber, inst, subscribe), [subscribe])
  if (inst.getSnapshot !== getSnapshot || snapshotChanged) {
    fiber.flags |= Passive
    pushEffect(HookHasEffect | HookPassive, { destroy: undefined }, updateStoreInstance.bind(null, fiber, inst, nextSnapshot, getSnapshot), null)
  }
  if (!includesBlockingLane(renderLanes)) pushStoreConsistencyCheck(getSnapshot, nextSnapshot)
  return nextSnapshot
}

function subscribeToStore<T>(fiber: Fiber, inst: StoreInstance<T>, subscribe: (cb: () => void) => () => void) {
  return subscribe(() => {
    if (checkIfSnapshotChanged(inst)) forceStoreRerender(fiber)
  })
}

/** After commit: remember what was rendered; the store may have changed since. */
function updateStoreInstance<T>(fiber: Fiber, inst: StoreInstance<T>, nextSnapshot: T, getSnapshot: () => T): void {
  inst.value = nextSnapshot
  inst.getSnapshot = getSnapshot
  if (checkIfSnapshotChanged(inst)) forceStoreRerender(fiber)
}

function checkIfSnapshotChanged<T>(inst: StoreInstance<T>): boolean {
  try {
    return !Object.is(inst.value, inst.getSnapshot())
  } catch {
    return true
  }
}

function forceStoreRerender(fiber: Fiber): void {
  const root = markUpdateLaneFromFiberToRoot(fiber, SyncLane)
  if (root !== null) scheduleUpdateOnFiber(root, fiber, SyncLane)
}

let storeConsistencyChecks: Array<{ getSnapshot: () => unknown; value: unknown }> = []

function pushStoreConsistencyCheck<T>(getSnapshot: () => T, value: T): void {
  storeConsistencyChecks.push({ getSnapshot, value })
}

/** Called by the work loop after a time-sliced render, before the commit. */
export function checkStoreConsistency(): boolean {
  const checks = storeConsistencyChecks
  storeConsistencyChecks = []
  return checks.every((check) => {
    try {
      return Object.is(check.getSnapshot(), check.value)
    } catch {
      return false
    }
  })
}

export function resetStoreConsistencyChecks(): void {
  storeConsistencyChecks = []
}

// ─── The dispatchers ─────────────────────────────────────────────────────

function readContextHook<T>(context: ContextLike<T>): T {
  return readContext(context)
}

const HooksDispatcherOnMount: Dispatcher = {
  readContext: readContextHook,
  useState: mountState,
  useReducer: mountReducer,
  useEffect: mountEffect,
  useLayoutEffect: mountLayoutEffect,
  useMemo: mountMemo,
  useCallback: mountCallback,
  useRef: mountRef,
  useContext: readContextHook,
  useTransition: mountTransition,
  useSyncExternalStore: mountSyncExternalStore,
  useId: mountId,
}

const HooksDispatcherOnUpdate: Dispatcher = {
  readContext: readContextHook,
  useState: updateState,
  useReducer: updateReducer as Dispatcher['useReducer'],
  useEffect: updateEffect,
  useLayoutEffect: updateLayoutEffect,
  useMemo: updateMemo,
  useCallback: updateCallback,
  useRef: updateRef,
  useContext: readContextHook,
  useTransition: updateTransition,
  useSyncExternalStore: updateSyncExternalStore,
  useId: updateId,
}

const HooksDispatcherOnRerender: Dispatcher = {
  ...HooksDispatcherOnUpdate,
  useState: rerenderState,
  useReducer: rerenderReducer as Dispatcher['useReducer'],
  useTransition: rerenderTransition,
}
