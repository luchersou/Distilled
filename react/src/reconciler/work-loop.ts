/**
 * The work loop: render a root, fiber by fiber, then commit it.
 *
 *   performUnitOfWork(fiber)
 *     beginWork  ──► returns a child?  go down to it
 *                    returns null?     completeUnitOfWork: complete this fiber,
 *                                      then its sibling (go down again) or its parent (go up)
 *
 *   root ─► App ─► ul ─► li(a) ─► "a"   begin, begin, begin, begin, complete "a",
 *                      └► li(b) ─► "b"  complete li(a), begin li(b), ... complete root
 *
 * A depth-first walk without recursion: the position is one variable,
 * `workInProgress`. So the loop can stop between any two fibers:
 *
 *   workLoopSync:        while (workInProgress) performUnitOfWork(...)
 *   workLoopConcurrent:  while (workInProgress && !shouldYield()) performUnitOfWork(...)
 *
 * Urgent lanes (a click, a default update) render with the sync loop: the
 * user is waiting for exactly that result. Transitions use the concurrent
 * loop: every 5 ms they give the browser its turn, and if something more
 * urgent was scheduled meanwhile, the half-built tree is simply dropped
 * (prepareFreshStack). Nothing on screen changed yet, so nothing needs
 * undoing. The render phase is pure: that is what makes this safe.
 *
 * Then the commit applies the finished tree in one go (./commit-work.ts).
 *
 * This file is a model of ReactFiberWorkLoop.js.
 */
import { ReactSharedInternals } from '../react/shared-internals.ts'
import { NormalPriority, scheduleCallback, shouldYield } from '../scheduler/index.ts'
import { beginWork } from './begin-work.ts'
import {
  commitLayoutEffects,
  commitMutationEffects,
  commitPassiveMountEffects,
  commitPassiveUnmountEffects,
  hasPendingPassiveDeletions,
  takeCommitErrors,
} from './commit-work.ts'
import { completeWork } from './complete-work.ts'
import { finishReadingContext, unwindContext } from './context.ts'
import {
  createWorkInProgress,
  enqueueRootUpdate,
  HostRoot,
  PassiveMask,
  trimRootUpdates,
  type Fiber,
  type FiberRoot,
  type RootUpdateQueue,
} from './fiber.ts'
import { checkStoreConsistency, resetHooksAfterThrow, resetStoreConsistencyChecks } from './hooks.ts'
import {
  DefaultEventPriority,
  DiscreteEventPriority,
  getHighestPriorityLane,
  includesBlockingLane,
  includesExpiredLane,
  includesSyncLane,
  lanesToEventPriority,
  markRootFinished,
  markRootUpdated,
  mergeLanes,
  NoLane,
  NoLanes,
  type EventPriority,
  type Lane,
  type Lanes,
} from './lanes.ts'
import { ensureRootIsScheduled, flushSyncWorkOnAllRoots, requestTransitionLane } from './root-scheduler.ts'

const NoContext = 0b000
const RenderContext = 0b010
const CommitContext = 0b100
let executionContext = NoContext

// The render in progress: which root, which lanes, and where we are.
let workInProgressRoot: FiberRoot | null = null
let workInProgress: Fiber | null = null
let workInProgressRootRenderLanes: Lanes = NoLanes
/** Updates that arrived while this render was in progress: still pending after its commit. */
let workInProgressRootInterleavedUpdatedLanes: Lanes = NoLanes

const RootInProgress = 0
const RootCompleted = 1
const RootErrored = 2
type ExitStatus = 0 | 1 | 2

// A commit whose useEffects have not run yet.
let rootWithPendingPassiveEffects: FiberRoot | null = null
let pendingPassiveEffectsFinishedWork: Fiber | null = null
let pendingPassiveEffectsLanes: Lanes = NoLanes

/** Errors thrown while rendering: reported after the tree is cleared. */
let pendingUncaughtErrors: unknown[] = []

// Guards against an update that keeps triggering itself during commits.
const NESTED_UPDATE_LIMIT = 50
let nestedUpdateCount = 0
let rootWithNestedUpdates: FiberRoot | null = null

let currentUpdatePriority: EventPriority = NoLane

export function getCurrentUpdatePriority(): EventPriority {
  return currentUpdatePriority
}

/** Renderers call this around event handlers: a click's updates get SyncLane. */
export function setCurrentUpdatePriority(priority: EventPriority): void {
  currentUpdatePriority = priority
}

export function getWorkInProgressRoot(): FiberRoot | null {
  return workInProgressRoot
}

export function getWorkInProgressRootRenderLanes(): Lanes {
  return workInProgressRootRenderLanes
}

export function isRenderingOrCommitting(): boolean {
  return (executionContext & (RenderContext | CommitContext)) !== NoContext
}

/** The lane for a new update: a transition's, the current event's, or Default. */
export function requestUpdateLane(_fiber: Fiber): Lane {
  if (ReactSharedInternals.T !== null) return requestTransitionLane()
  if (currentUpdatePriority !== NoLane) return currentUpdatePriority
  return DefaultEventPriority
}

/**
 * Records `lane` on the fiber and on every ancestor's `childLanes`, so
 * the render can find its way down to it. Returns the root, or null if the
 * fiber is no longer mounted (an update after unmount does nothing).
 */
export function markUpdateLaneFromFiberToRoot(sourceFiber: Fiber, lane: Lane): FiberRoot | null {
  sourceFiber.lanes = mergeLanes(sourceFiber.lanes, lane)
  if (sourceFiber.alternate !== null) sourceFiber.alternate.lanes = mergeLanes(sourceFiber.alternate.lanes, lane)
  let node = sourceFiber
  let parent = sourceFiber.return
  while (parent !== null) {
    parent.childLanes = mergeLanes(parent.childLanes, lane)
    if (parent.alternate !== null) parent.alternate.childLanes = mergeLanes(parent.alternate.childLanes, lane)
    node = parent
    parent = parent.return
  }
  return node.tag === HostRoot ? (node.stateNode as FiberRoot) : null
}

export function scheduleUpdateOnFiber(root: FiberRoot, _fiber: Fiber, lane: Lane): void {
  if (nestedUpdateCount > NESTED_UPDATE_LIMIT) {
    nestedUpdateCount = 0
    rootWithNestedUpdates = null
    throw new Error(
      'Maximum update depth exceeded. This can happen when a component repeatedly calls setState inside useLayoutEffect or useEffect.',
    )
  }
  markRootUpdated(root, lane)
  if (root === workInProgressRoot && (executionContext & RenderContext) === NoContext) {
    // An update between two slices of this root's render. The render goes
    // on (unless the update is more urgent), and the lane stays pending.
    workInProgressRootInterleavedUpdatedLanes = mergeLanes(workInProgressRootInterleavedUpdatedLanes, lane)
  }
  ensureRootIsScheduled(root)
}

/** Entry point for every render: picks the loop, renders, commits. */
export function performWorkOnRoot(root: FiberRoot, lanes: Lanes, forceSync: boolean): void {
  if (isRenderingOrCommitting()) throw new Error('Should not already be working.')

  // Expired lanes (starved by urgent work) are no longer time-sliced.
  const shouldTimeSlice = !forceSync && !includesBlockingLane(lanes) && !includesExpiredLane(root, lanes)
  let exitStatus = shouldTimeSlice ? renderRootConcurrent(root, lanes) : renderRootSync(root, lanes)
  if (exitStatus === RootInProgress) return // yielded; the scheduler task will continue

  if (exitStatus === RootCompleted && shouldTimeSlice && !checkStoreConsistency()) {
    // An external store changed during the time-sliced render: the tree
    // may show two versions of it. Render again, without yielding.
    exitStatus = renderRootSync(root, lanes)
  }
  if (exitStatus === RootErrored) {
    // A component threw. With no error boundaries, the root is cleared: render it again with nothing.
    exitStatus = renderRootSync(root, lanes)
  }
  commitRoot(root, root.current.alternate!, lanes)
}

function prepareFreshStack(root: FiberRoot, lanes: Lanes): void {
  if (workInProgress !== null) {
    // Interrupted: throw the half-built tree away, and pop the context
    // values its unfinished providers pushed.
    unwindContext(workInProgress.return)
  }
  workInProgressRoot = root
  workInProgress = createWorkInProgress(root.current, null)
  workInProgressRootRenderLanes = lanes
  workInProgressRootInterleavedUpdatedLanes = NoLanes
  resetStoreConsistencyChecks()
}

function renderRootSync(root: FiberRoot, lanes: Lanes): ExitStatus {
  const prevExecutionContext = executionContext
  executionContext |= RenderContext
  if (workInProgressRoot !== root || workInProgressRootRenderLanes !== lanes) prepareFreshStack(root, lanes)
  try {
    while (workInProgress !== null) performUnitOfWork(workInProgress)
  } catch (error) {
    handleThrow(root, error)
    return RootErrored
  } finally {
    executionContext = prevExecutionContext
  }
  workInProgressRoot = null
  workInProgressRootRenderLanes = NoLanes
  return RootCompleted
}

function renderRootConcurrent(root: FiberRoot, lanes: Lanes): ExitStatus {
  const prevExecutionContext = executionContext
  executionContext |= RenderContext
  // Same root and lanes as the paused render: resume where it stopped.
  // Anything else: start over.
  if (workInProgressRoot !== root || workInProgressRootRenderLanes !== lanes) prepareFreshStack(root, lanes)
  try {
    while (workInProgress !== null && !shouldYield()) performUnitOfWork(workInProgress)
  } catch (error) {
    handleThrow(root, error)
    return RootErrored
  } finally {
    executionContext = prevExecutionContext
  }
  if (workInProgress !== null) return RootInProgress
  workInProgressRoot = null
  workInProgressRootRenderLanes = NoLanes
  return RootCompleted
}

function performUnitOfWork(unitOfWork: Fiber): void {
  const current = unitOfWork.alternate
  const next = beginWork(current, unitOfWork, workInProgressRootRenderLanes)
  unitOfWork.memoizedProps = unitOfWork.pendingProps
  if (next === null) completeUnitOfWork(unitOfWork)
  else workInProgress = next
}

function completeUnitOfWork(unitOfWork: Fiber): void {
  let completedWork: Fiber | null = unitOfWork
  do {
    completeWork(completedWork.alternate, completedWork, workInProgressRoot!)
    const sibling: Fiber | null = completedWork.sibling
    if (sibling !== null) {
      workInProgress = sibling // the sibling still has to begin
      return
    }
    completedWork = completedWork.return // all children done: complete the parent
    workInProgress = completedWork
  } while (completedWork !== null)
}

/**
 * A component threw while rendering. Without error boundaries (class
 * components, not in this model) nothing can render a fallback, so as in
 * React 19 the root is cleared and the error reported after the commit.
 */
function handleThrow(root: FiberRoot, error: unknown): void {
  resetHooksAfterThrow()
  finishReadingContext()
  if (workInProgress !== null) unwindContext(workInProgress.return)
  const lane = getHighestPriorityLane(workInProgressRootRenderLanes)
  workInProgress = null
  workInProgressRoot = null
  workInProgressRootRenderLanes = NoLanes
  pendingUncaughtErrors.push(error)
  enqueueRootUpdate(root.current, { lane, element: null })
  markUpdateLaneFromFiberToRoot(root.current, lane)
}

function commitRoot(root: FiberRoot, finishedWork: Fiber, lanes: Lanes): void {
  // The previous commit's useEffects run before this one starts.
  flushPassiveEffects()

  const prevExecutionContext = executionContext
  const previousPriority = currentUpdatePriority
  executionContext |= CommitContext
  // Updates scheduled during the commit (in layout effects) are sync: they
  // render before the browser paints, so the user never sees the in-between.
  currentUpdatePriority = DiscreteEventPriority

  const remainingLanes = mergeLanes(
    mergeLanes(finishedWork.lanes, finishedWork.childLanes),
    workInProgressRootInterleavedUpdatedLanes,
  )
  markRootFinished(root, remainingLanes)
  trimRootUpdates(finishedWork.updateQueue as RootUpdateQueue, lanes)
  root.callbackNode = null
  root.callbackPriority = NoLane

  try {
    root.host.prepareForCommit?.(root.containerInfo)
    commitMutationEffects(root, finishedWork)
    root.host.resetAfterCommit?.(root.containerInfo)
    // The swap. Cleanups above saw the old tree; layout effects see the new one.
    root.current = finishedWork
    commitLayoutEffects(finishedWork, root)
  } finally {
    executionContext = prevExecutionContext
    currentUpdatePriority = previousPriority
  }

  if ((finishedWork.subtreeFlags & PassiveMask) !== 0 || (finishedWork.flags & PassiveMask) !== 0 || hasPendingPassiveDeletions()) {
    rootWithPendingPassiveEffects = root
    pendingPassiveEffectsFinishedWork = finishedWork
    pendingPassiveEffectsLanes = lanes
    // Later, after the browser painted.
    scheduleCallback(NormalPriority, () => {
      flushPassiveEffects()
      return null
    })
  }

  if (includesSyncLane(root.pendingLanes)) {
    // Sync work left right after a commit: a layout effect updating state.
    if (root === rootWithNestedUpdates) nestedUpdateCount++
    else {
      nestedUpdateCount = 0
      rootWithNestedUpdates = root
    }
  } else {
    nestedUpdateCount = 0
  }

  ensureRootIsScheduled(root)

  // A discrete update (a click) runs its effects right away, so the next
  // event sees their result.
  if (includesSyncLane(pendingPassiveEffectsLanes)) flushPassiveEffects()

  reportErrors(root, [...pendingUncaughtErrors.splice(0), ...takeCommitErrors()])
  flushSyncWorkOnAllRoots()
}

function reportErrors(root: FiberRoot, errors: unknown[]): void {
  for (const error of errors) root.onUncaughtError(error)
}

/** Runs the pending useEffect cleanups and setups. Returns whether there were any. */
export function flushPassiveEffects(): boolean {
  const root = rootWithPendingPassiveEffects
  const finishedWork = pendingPassiveEffectsFinishedWork
  if (root === null || finishedWork === null) return false
  const lanes = pendingPassiveEffectsLanes
  rootWithPendingPassiveEffects = null
  pendingPassiveEffectsFinishedWork = null
  pendingPassiveEffectsLanes = NoLanes

  const prevExecutionContext = executionContext
  const previousPriority = currentUpdatePriority
  executionContext |= CommitContext
  // Updates from effects are no more urgent than Default.
  const priority = lanesToEventPriority(lanes)
  currentUpdatePriority = priority > DefaultEventPriority ? priority : DefaultEventPriority
  try {
    commitPassiveUnmountEffects(finishedWork)
    commitPassiveMountEffects(finishedWork)
  } finally {
    executionContext = prevExecutionContext
    currentUpdatePriority = previousPriority
  }
  reportErrors(root, takeCommitErrors())
  flushSyncWorkOnAllRoots()
  return true
}

/**
 * Runs `fn` with discrete priority and renders the result before
 * returning: `flushSync(() => setCount(1))` leaves the DOM updated.
 */
export function flushSync<R>(fn?: () => R): R {
  const prevTransition = ReactSharedInternals.T
  const previousPriority = currentUpdatePriority
  let result: R
  try {
    ReactSharedInternals.T = null
    currentUpdatePriority = DiscreteEventPriority
    result = fn?.() as R
  } finally {
    ReactSharedInternals.T = prevTransition
    currentUpdatePriority = previousPriority
  }
  if (!isRenderingOrCommitting()) flushSyncWorkOnAllRoots()
  return result
}
