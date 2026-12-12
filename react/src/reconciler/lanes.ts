/**
 * Lanes: priorities as bits.
 *
 *   bit:   1      3          5         8 ─────────── 21         29
 *          Sync   Input      Default   Transition 1..14         Idle
 *          click  mousemove  setTimeout startTransition         offscreen-ish work
 *          ◄── more urgent                              less urgent ──►
 *
 * Every update gets one lane. A fiber records the lanes of its pending
 * updates (`fiber.lanes`) and of its subtree's (`fiber.childLanes`), and the
 * root records all of them (`root.pendingLanes`). A render works on a *set*
 * of lanes at once, and set operations are single bitwise instructions:
 *
 *   merge:        a | b              "both"
 *   includes:     (a & b) !== 0      "does this render cover that update?"
 *   highest:      lanes & -lanes     the lowest set bit, i.e. the most urgent
 *
 * A render at the Sync lane skips (and keeps) updates in transition lanes:
 * they are rendered later, on top of the urgent ones. That is how one
 * component can have an urgent update and a slow one in flight at once.
 *
 * The values are the original's (packages/react-reconciler/src/ReactFiberLane.js).
 * Hydration, gesture, retry, offscreen and deferred lanes are left out.
 */
import type { FiberRoot } from './fiber.ts'

export type Lane = number
export type Lanes = number

export const NoLanes: Lanes = /*              */ 0b0000000000000000000000000000000
export const NoLane: Lane = /*                */ 0b0000000000000000000000000000000
export const SyncLane: Lane = /*              */ 0b0000000000000000000000000000010
export const InputContinuousLane: Lane = /*   */ 0b0000000000000000000000000001000
export const DefaultLane: Lane = /*           */ 0b0000000000000000000000000100000
export const TransitionLanes: Lanes = /*      */ 0b0000000001111111111111100000000
const TransitionLane1: Lane = /*              */ 0b0000000000000000000000100000000
export const IdleLane: Lane = /*              */ 0b0010000000000000000000000000000
const NonIdleLanes: Lanes = /*                */ 0b0000111111111111111111111111111

/** Lanes that must render without yielding: the user is waiting for them. */
const BlockingLanes = SyncLane | InputContinuousLane | DefaultLane

export const TotalLanes = 31
export const NoTimestamp = -1

export function getHighestPriorityLane(lanes: Lanes): Lane {
  return lanes & -lanes
}

/** The lanes to render together: the most urgent one, or every pending transition at once. */
export function getHighestPriorityLanes(lanes: Lanes): Lanes {
  const highest = getHighestPriorityLane(lanes)
  if (highest & TransitionLanes) return lanes & TransitionLanes
  return highest
}

export function includesSomeLane(a: Lanes, b: Lanes): boolean {
  return (a & b) !== NoLanes
}

export function isSubsetOfLanes(set: Lanes, subset: Lanes): boolean {
  return (set & subset) === subset
}

export function mergeLanes(a: Lanes, b: Lanes): Lanes {
  return a | b
}

export function removeLanes(set: Lanes, subset: Lanes): Lanes {
  return set & ~subset
}

export function includesSyncLane(lanes: Lanes): boolean {
  return (lanes & SyncLane) !== NoLanes
}

/** Blocking lanes render in one go; only transitions (and idle work) are time-sliced. */
export function includesBlockingLane(lanes: Lanes): boolean {
  return (lanes & BlockingLanes) !== NoLanes
}

export function isTransitionLane(lane: Lane): boolean {
  return (lane & TransitionLanes) !== NoLanes
}

export function includesOnlyTransitions(lanes: Lanes): boolean {
  return (lanes & TransitionLanes) === lanes
}

// Each startTransition takes the next transition lane, round-robin, so
// unrelated transitions can, in principle, finish separately.
let nextTransitionLane: Lane = TransitionLane1

export function claimNextTransitionLane(): Lane {
  const lane = nextTransitionLane
  nextTransitionLane <<= 1
  if ((nextTransitionLane & TransitionLanes) === NoLanes) nextTransitionLane = TransitionLane1
  return lane
}

function laneToIndex(lane: Lane): number {
  return 31 - Math.clz32(lane)
}

export function createLaneMap<T>(initial: T): T[] {
  return Array.from({ length: TotalLanes }, () => initial)
}

/**
 * Which lanes to render next. Normally the most urgent pending ones. But a
 * render already in progress is not thrown away for something of equal or
 * lower priority, and a default update does not interrupt a transition.
 */
export function getNextLanes(root: FiberRoot, wipLanes: Lanes): Lanes {
  const pendingLanes = root.pendingLanes
  if (pendingLanes === NoLanes) return NoLanes

  const nonIdle = pendingLanes & NonIdleLanes
  const nextLanes = getHighestPriorityLanes(nonIdle !== NoLanes ? nonIdle : pendingLanes)

  if (wipLanes !== NoLanes && wipLanes !== nextLanes) {
    const nextLane = getHighestPriorityLane(nextLanes)
    const wipLane = getHighestPriorityLane(wipLanes)
    // Bits decrease in priority to the left: a bigger number is less urgent.
    if (nextLane >= wipLane || (nextLane === DefaultLane && (wipLane & TransitionLanes) !== NoLanes)) {
      return wipLanes
    }
  }
  return nextLanes
}

export function markRootUpdated(root: FiberRoot, lane: Lane): void {
  root.pendingLanes |= lane
}

/** After a commit: whatever the finished tree still has pending stays; the rest is done. */
export function markRootFinished(root: FiberRoot, remainingLanes: Lanes): void {
  const noLongerPending = root.pendingLanes & ~remainingLanes
  root.pendingLanes = remainingLanes
  root.expiredLanes &= remainingLanes
  let lanes = noLongerPending
  while (lanes > 0) {
    const index = laneToIndex(lanes)
    root.expirationTimes[index] = NoTimestamp
    lanes &= ~(1 << index)
  }
}

/**
 * Starvation guard. Each pending lane gets a deadline the first time it is
 * seen. A lane still pending after its deadline (a transition interrupted
 * over and over by urgent updates) is marked expired, and expired lanes
 * render without yielding: they cannot be interrupted any more.
 */
export function markStarvedLanesAsExpired(root: FiberRoot, currentTime: number): void {
  let lanes = root.pendingLanes
  while (lanes > 0) {
    const index = laneToIndex(lanes)
    const lane = 1 << index
    const expirationTime = root.expirationTimes[index]!
    if (expirationTime === NoTimestamp) {
      root.expirationTimes[index] = computeExpirationTime(lane, currentTime)
    } else if (expirationTime <= currentTime) {
      root.expiredLanes |= lane
    }
    lanes &= ~lane
  }
}

function computeExpirationTime(lane: Lane, currentTime: number): number {
  if (lane & (SyncLane | InputContinuousLane)) return currentTime + 250
  if (lane & (DefaultLane | TransitionLanes)) return currentTime + 5000
  return NoTimestamp // idle work never expires
}

export function includesExpiredLane(root: FiberRoot, lanes: Lanes): boolean {
  return (lanes & root.expiredLanes) !== NoLanes
}

/*
 * Event priorities: what kind of user event caused an update. A renderer
 * reports it (a click is discrete, a mousemove continuous) and it decides
 * the update's lane. They are lanes themselves.
 */
export type EventPriority = Lane
export const DiscreteEventPriority: EventPriority = SyncLane
export const ContinuousEventPriority: EventPriority = InputContinuousLane
export const DefaultEventPriority: EventPriority = DefaultLane
export const IdleEventPriority: EventPriority = IdleLane

export function lanesToEventPriority(lanes: Lanes): EventPriority {
  const lane = getHighestPriorityLane(lanes)
  if (lane !== NoLane && lane <= DiscreteEventPriority) return DiscreteEventPriority
  if (lane <= ContinuousEventPriority) return ContinuousEventPriority
  if (includesNonIdleWork(lane)) return DefaultEventPriority
  return IdleEventPriority
}

function includesNonIdleWork(lanes: Lanes): boolean {
  return (lanes & NonIdleLanes) !== NoLanes
}
