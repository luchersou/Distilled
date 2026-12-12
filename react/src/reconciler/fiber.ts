/**
 * Fibers: the reconciler's own tree, one node per component or host node.
 *
 *              HostRoot
 *                 │ child
 *                 ▼
 *                App ──────────────────────────────── return points up
 *                 │ child
 *                 ▼
 *               <ul> ── child ──► <li key=a> ── sibling ──► <li key=b>
 *
 * Elements describe; fibers *remember*. A fiber holds what a component
 * needs between renders: its state (`memoizedState`, the list of hooks),
 * its last props, its pending updates (`lanes`), and what must change on
 * screen (`flags`). The links `child`, `sibling` and `return` make the
 * tree walkable with a loop instead of recursion, so the walk can stop
 * after any fiber and resume later: that is what makes rendering
 * interruptible.
 *
 * Double buffering: every fiber has an `alternate`. `root.current` is the
 * tree on screen. A render builds the work-in-progress tree from the
 * alternates, reusing their objects, and the commit swaps the pointer.
 * The previous tree becomes the next render's scratch space.
 *
 *   current tree  ◄── alternate ──►  work-in-progress tree
 *   (what's shown)                   (being rendered; may be thrown away)
 */
import {
  REACT_CONTEXT_TYPE,
  REACT_FRAGMENT_TYPE,
  REACT_MEMO_TYPE,
  type ElementType,
  type Key,
  type ReactElement,
} from '../react/element.ts'
import type { ContextLike } from '../react/shared-internals.ts'
import type { Task } from '../scheduler/index.ts'
import type { HostConfig } from './host-config.ts'
import { createLaneMap, isSubsetOfLanes, NoLane, NoLanes, NoTimestamp, type Lane, type Lanes } from './lanes.ts'

/** What kind of fiber this is. The numbers are the original's (ReactWorkTags.js). */
export const FunctionComponent = 0
export const HostRoot = 3
export const HostComponent = 5
export const HostText = 6
export const Fragment = 7
export const ContextProvider = 10
export const MemoComponent = 14
export type WorkTag = 0 | 3 | 5 | 6 | 7 | 10 | 14

/**
 * Flags: what the commit must do for this fiber. `subtreeFlags` is the OR
 * of every descendant's flags, so the commit skips whole subtrees that
 * need nothing. The values are the original's (ReactFiberFlags.js).
 */
export const NoFlags = 0
export const PerformedWork = 0b1 // the component rendered (vs. bailed out)
export const Placement = 0b10 // insert or move the host node
export const Update = 0b100 // props changed, or a layout effect to run
export const ChildDeletion = 0b10000 // some children are in `deletions`
export const Ref = 0b1000000000 // attach a ref
export const Passive = 0b100000000000 // a useEffect to run
export const MutationMask = Placement | Update | ChildDeletion | Ref
export const LayoutMask = Update | Ref
export const PassiveMask = Passive | ChildDeletion

export interface ContextDependency {
  context: ContextLike<unknown>
  memoizedValue: unknown
  next: ContextDependency | null
}

export interface Dependencies {
  lanes: Lanes
  firstContext: ContextDependency | null
}

export class Fiber {
  // Identity.
  tag: WorkTag
  key: Key
  /** The function, the tag name ('div'), or the context/memo object. */
  type: any = null
  /** The host node (DOM element, text node), or the FiberRoot for a HostRoot. */
  stateNode: any = null

  // The tree.
  return: Fiber | null = null
  child: Fiber | null = null
  sibling: Fiber | null = null
  /** Position among its siblings, to detect moves. */
  index = 0
  ref: any = null
  /** What a callback ref returned (React 19): called instead of `ref(null)` on detach. */
  refCleanup: (() => void) | null = null

  // Inputs and outputs of a render.
  pendingProps: any
  memoizedProps: any = null
  /** A component's hooks (a linked list); a HostRoot's `{ element }`. */
  memoizedState: any = null
  /** A component's effects; a HostRoot's queued `root.render()` calls. */
  updateQueue: any = null
  /** Contexts this component read, to re-render it when they change. */
  dependencies: Dependencies | null = null

  // Effects.
  flags = NoFlags
  subtreeFlags = NoFlags
  deletions: Fiber[] | null = null

  // Pending work.
  /** Lanes of this fiber's own pending updates. */
  lanes: Lanes = NoLanes
  /** Lanes pending anywhere below: lets a render skip clean subtrees. */
  childLanes: Lanes = NoLanes

  alternate: Fiber | null = null

  constructor(tag: WorkTag, pendingProps: any, key: Key) {
    this.tag = tag
    this.pendingProps = pendingProps
    this.key = key
  }
}

/**
 * The work-in-progress copy of `current`. Reuses the alternate from two
 * renders ago when there is one, which keeps allocation low: a tree is
 * rendered into two sets of objects, back and forth.
 */
export function createWorkInProgress(current: Fiber, pendingProps: any): Fiber {
  let workInProgress = current.alternate
  if (workInProgress === null) {
    workInProgress = new Fiber(current.tag, pendingProps, current.key)
    workInProgress.type = current.type
    workInProgress.stateNode = current.stateNode
    workInProgress.alternate = current
    current.alternate = workInProgress
  } else {
    workInProgress.pendingProps = pendingProps
    workInProgress.type = current.type
    // Effects found in the previous render of this buffer are stale.
    workInProgress.flags = NoFlags
    workInProgress.subtreeFlags = NoFlags
    workInProgress.deletions = null
  }
  workInProgress.lanes = current.lanes
  workInProgress.childLanes = current.childLanes
  workInProgress.child = current.child
  workInProgress.memoizedProps = current.memoizedProps
  workInProgress.memoizedState = current.memoizedState
  workInProgress.updateQueue = current.updateQueue
  const deps = current.dependencies
  workInProgress.dependencies = deps === null ? null : { lanes: deps.lanes, firstContext: deps.firstContext }
  workInProgress.sibling = current.sibling
  workInProgress.index = current.index
  workInProgress.ref = current.ref
  return workInProgress
}

/** Picks the fiber tag for an element's `type`. */
export function createFiberFromTypeAndProps(type: ElementType, key: Key, pendingProps: any, lanes: Lanes): Fiber {
  let tag: WorkTag
  if (typeof type === 'function') tag = FunctionComponent
  else if (typeof type === 'string') tag = HostComponent
  else if ((type as unknown) === REACT_FRAGMENT_TYPE) return createFiberFromFragment(pendingProps.children, lanes, key)
  else if ((type as any)?.$$typeof === REACT_CONTEXT_TYPE) tag = ContextProvider
  else if ((type as any)?.$$typeof === REACT_MEMO_TYPE) tag = MemoComponent
  else {
    throw new Error(
      `Element type is invalid: expected a string (for built-in components) or a function, but got: ${
        type === null ? 'null' : typeof type
      }.`,
    )
  }
  const fiber = new Fiber(tag, pendingProps, key)
  fiber.type = type
  fiber.lanes = lanes
  return fiber
}

export function createFiberFromElement(element: ReactElement, lanes: Lanes): Fiber {
  const fiber = createFiberFromTypeAndProps(element.type, element.key, element.props, lanes)
  return fiber
}

/** A Fragment's props *are* its children: there is nothing else to keep. */
export function createFiberFromFragment(elements: unknown, lanes: Lanes, key: Key): Fiber {
  const fiber = new Fiber(Fragment, elements, key)
  fiber.lanes = lanes
  return fiber
}

export function createFiberFromText(content: string, lanes: Lanes): Fiber {
  const fiber = new Fiber(HostText, content, null)
  fiber.lanes = lanes
  return fiber
}

/**
 * One per `createRoot()`. Not a fiber: the object that owns the two trees
 * and the bookkeeping of pending work.
 */
export interface FiberRoot {
  /** The host's container (a DOM element, the test renderer's root object). */
  containerInfo: any
  /** The renderer that owns this root. */
  host: HostConfig
  /** The HostRoot fiber of the tree on screen. */
  current: Fiber
  /** Lanes with pending updates anywhere in the tree. */
  pendingLanes: Lanes
  /** Lanes past their deadline: render them without yielding. */
  expiredLanes: Lanes
  expirationTimes: number[]
  /** The scheduler task that will render this root, and its priority. */
  callbackNode: Task | null
  callbackPriority: Lane
  /** The next root in the list of roots with work (see ./root-scheduler.ts). */
  next: FiberRoot | null
  /** Called with errors no component handled; the tree is unmounted first. */
  onUncaughtError: (error: unknown) => void
}

function defaultOnUncaughtError(error: unknown): void {
  if (typeof (globalThis as any).reportError === 'function') (globalThis as any).reportError(error)
  else console.error(error)
}

export function createFiberRoot(
  containerInfo: any,
  host: HostConfig,
  onUncaughtError: (error: unknown) => void = defaultOnUncaughtError,
): FiberRoot {
  const uninitializedFiber = new Fiber(HostRoot, null, null)
  const root: FiberRoot = {
    containerInfo,
    host,
    current: uninitializedFiber,
    pendingLanes: NoLanes,
    expiredLanes: NoLanes,
    expirationTimes: createLaneMap(NoTimestamp),
    callbackNode: null,
    callbackPriority: NoLane,
    next: null,
    onUncaughtError,
  }
  uninitializedFiber.stateNode = root
  uninitializedFiber.memoizedState = { element: null }
  const queue: RootUpdateQueue = { baseElement: null, updates: [] }
  uninitializedFiber.updateQueue = queue
  return root
}

/*
 * The HostRoot's update queue: one entry per `root.render(element)`.
 * Shared by both HostRoot fibers. A render applies the entries in its
 * lanes, in order, and skips the others; the commit then drops the
 * applied prefix. An applied entry that follows a skipped one is kept,
 * with NoLane (included in every render), so the later render replays the
 * queue in its original order (the same rule as hook updates, see
 * ./hooks.ts).
 */
export interface RootUpdate {
  lane: Lane
  element: unknown
}

export interface RootUpdateQueue {
  baseElement: unknown
  updates: RootUpdate[]
}

export function enqueueRootUpdate(rootFiber: Fiber, update: RootUpdate): void {
  ;(rootFiber.updateQueue as RootUpdateQueue).updates.push(update)
}

/** The element this render shows, and the lanes of the entries it skipped. */
export function processRootUpdates(queue: RootUpdateQueue, renderLanes: Lanes): { element: unknown; skipped: Lanes } {
  let element = queue.baseElement
  let skipped = NoLanes
  for (const update of queue.updates) {
    if (isSubsetOfLanes(renderLanes, update.lane)) element = update.element
    else skipped |= update.lane
  }
  return { element, skipped }
}

export function trimRootUpdates(queue: RootUpdateQueue, committedLanes: Lanes): void {
  let i = 0
  while (i < queue.updates.length && isSubsetOfLanes(committedLanes, queue.updates[i]!.lane)) {
    queue.baseElement = queue.updates[i]!.element
    i++
  }
  queue.updates = queue.updates.slice(i)
  for (const update of queue.updates) {
    if (isSubsetOfLanes(committedLanes, update.lane)) update.lane = NoLane
  }
}
