/**
 * The root scheduler: decides when each root renders.
 *
 *   setState ─► scheduleUpdateOnFiber ─► ensureRootIsScheduled(root)
 *                                           │ adds the root to a list, queues ONE microtask
 *                                           ▼
 *                         processRootScheduleInMicrotask
 *                           for each root: the most urgent pending lanes
 *                             SyncLane           → rendered right here, at the end of the microtask
 *                             anything else      → one scheduler task per root, at the matching priority
 *
 * Why a microtask: every setState in the same event (or the same tick of
 * any callback, timers and promises included) lands before it runs, so
 * they render together. That is automatic batching: ten setStates, one
 * render.
 *
 * A root has at most one scheduler task. When a more urgent update comes
 * in, the task is cancelled and a new one scheduled at the new priority;
 * when the priority is the same, the existing task is kept and keeps
 * rendering the work in progress.
 *
 * This file is a model of ReactFiberRootScheduler.js.
 */
import {
  cancelCallback,
  IdlePriority,
  ImmediatePriority,
  NormalPriority,
  now,
  scheduleCallback,
  UserBlockingPriority,
  type Callback,
  type PriorityLevel,
} from '../scheduler/index.ts'
import type { FiberRoot } from './fiber.ts'
import {
  claimNextTransitionLane,
  ContinuousEventPriority,
  DefaultEventPriority,
  DiscreteEventPriority,
  getHighestPriorityLane,
  getNextLanes,
  includesSyncLane,
  lanesToEventPriority,
  markStarvedLanesAsExpired,
  NoLane,
  NoLanes,
  type Lane,
  type Lanes,
} from './lanes.ts'
import {
  flushPassiveEffects,
  getWorkInProgressRoot,
  getWorkInProgressRootRenderLanes,
  isRenderingOrCommitting,
  performWorkOnRoot,
} from './work-loop.ts'

// Roots with pending work, as a linked list through `root.next`.
let firstScheduledRoot: FiberRoot | null = null
let lastScheduledRoot: FiberRoot | null = null
let didScheduleMicrotask = false
let mightHavePendingSyncWork = false
let isFlushingWork = false

/** One lane shared by every startTransition in the same event. */
let currentEventTransitionLane: Lane = NoLane

export function requestTransitionLane(): Lane {
  if (currentEventTransitionLane === NoLane) currentEventTransitionLane = claimNextTransitionLane()
  return currentEventTransitionLane
}

export function ensureRootIsScheduled(root: FiberRoot): void {
  if (root !== lastScheduledRoot && root.next === null) {
    if (lastScheduledRoot === null) firstScheduledRoot = lastScheduledRoot = root
    else {
      lastScheduledRoot.next = root
      lastScheduledRoot = root
    }
  }
  // Cheap to over-approximate: the microtask checks.
  mightHavePendingSyncWork = true
  if (!didScheduleMicrotask) {
    didScheduleMicrotask = true
    queueMicrotask(processRootScheduleInMicrotask)
  }
}

function processRootScheduleInMicrotask(): void {
  didScheduleMicrotask = false
  mightHavePendingSyncWork = false
  const currentTime = now()
  let prev: FiberRoot | null = null
  let root = firstScheduledRoot
  while (root !== null) {
    const next: FiberRoot | null = root.next
    const nextLanes = scheduleTaskForRootDuringMicrotask(root, currentTime)
    if (nextLanes === NoLane) {
      // No work left: take the root off the list.
      root.next = null
      if (prev === null) firstScheduledRoot = next
      else prev.next = next
      if (next === null) lastScheduledRoot = prev
    } else {
      prev = root
      if (includesSyncLane(nextLanes)) mightHavePendingSyncWork = true
    }
    root = next
  }
  currentEventTransitionLane = NoLane
  flushSyncWorkAcrossRoots()
}

function scheduleTaskForRootDuringMicrotask(root: FiberRoot, currentTime: number): Lane {
  markStarvedLanesAsExpired(root, currentTime)
  const workInProgressRoot = getWorkInProgressRoot()
  const nextLanes = getNextLanes(root, root === workInProgressRoot ? getWorkInProgressRootRenderLanes() : NoLanes)
  const existingCallbackNode = root.callbackNode

  if (nextLanes === NoLanes) {
    if (existingCallbackNode !== null) cancelCallback(existingCallbackNode)
    root.callbackNode = null
    root.callbackPriority = NoLane
    return NoLane
  }

  if (includesSyncLane(nextLanes)) {
    // Sync work needs no task: flushSyncWorkAcrossRoots does it at the end
    // of this microtask. A transition task in progress is cancelled; its
    // half-built tree will be discarded when the sync render starts.
    if (existingCallbackNode !== null) cancelCallback(existingCallbackNode)
    root.callbackPriority = DiscreteEventPriority
    root.callbackNode = null
    return DiscreteEventPriority
  }

  const newCallbackPriority = getHighestPriorityLane(nextLanes)
  if (newCallbackPriority === root.callbackPriority && existingCallbackNode !== null) {
    return newCallbackPriority // the task we have is the right one
  }
  if (existingCallbackNode !== null) cancelCallback(existingCallbackNode)

  let schedulerPriority: PriorityLevel
  switch (lanesToEventPriority(nextLanes)) {
    case DiscreteEventPriority:
      schedulerPriority = ImmediatePriority
      break
    case ContinuousEventPriority:
      schedulerPriority = UserBlockingPriority
      break
    case DefaultEventPriority:
      schedulerPriority = NormalPriority
      break
    default:
      schedulerPriority = IdlePriority
  }
  root.callbackPriority = newCallbackPriority
  root.callbackNode = scheduleCallback(schedulerPriority, performWorkOnRootViaSchedulerTask.bind(null, root))
  return newCallbackPriority
}

/**
 * The scheduler task. Renders (a slice, for transitions), then returns
 * itself as a continuation while the same task is still the right one.
 */
function performWorkOnRootViaSchedulerTask(root: FiberRoot, didTimeout: boolean): Callback | null {
  const originalCallbackNode = root.callbackNode
  if (flushPassiveEffects() && root.callbackNode !== originalCallbackNode) {
    return null // an effect scheduled more urgent work, with its own task
  }
  const workInProgressRoot = getWorkInProgressRoot()
  const lanes = getNextLanes(root, root === workInProgressRoot ? getWorkInProgressRootRenderLanes() : NoLanes)
  if (lanes === NoLanes) return null

  // The scheduler says the task is past its deadline: finish without yielding.
  performWorkOnRoot(root, lanes, didTimeout)

  scheduleTaskForRootDuringMicrotask(root, now())
  if (root.callbackNode !== null && root.callbackNode === originalCallbackNode) {
    return performWorkOnRootViaSchedulerTask.bind(null, root)
  }
  return null
}

function performSyncWorkOnRoot(root: FiberRoot, lanes: Lanes): void {
  // Effects first: they may schedule more work at this priority.
  if (flushPassiveEffects()) return
  performWorkOnRoot(root, lanes, true)
}

/** Renders every root that has sync work, until none has. */
export function flushSyncWorkOnAllRoots(): void {
  flushSyncWorkAcrossRoots()
}

function flushSyncWorkAcrossRoots(): void {
  if (isFlushingWork || !mightHavePendingSyncWork || isRenderingOrCommitting()) return
  isFlushingWork = true
  try {
    let didPerformSomeWork: boolean
    do {
      didPerformSomeWork = false
      let root = firstScheduledRoot
      while (root !== null) {
        const workInProgressRoot = getWorkInProgressRoot()
        const nextLanes = getNextLanes(root, root === workInProgressRoot ? getWorkInProgressRootRenderLanes() : NoLanes)
        if (includesSyncLane(nextLanes)) {
          didPerformSomeWork = true
          performSyncWorkOnRoot(root, nextLanes)
        }
        root = root.next
      }
    } while (didPerformSomeWork)
  } finally {
    isFlushingWork = false
  }
}
