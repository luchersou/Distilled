/**
 * beginWork: the way down. Render one fiber, return its first child.
 *
 *   beginWork(App)    calls App(props), reconciles what it returned → returns App's first child
 *   beginWork(<ul>)   reconciles props.children                       → returns the first <li>
 *   beginWork("hi")   text has no children                            → returns null: complete it
 *
 * Most of the work is *not* rendering. Before calling anything, beginWork
 * asks whether this fiber can bail out: same props object as last time (a
 * parent that did not re-render hands down the very same element), no
 * update in the lanes being rendered, no changed context. Then the whole
 * subtree is skipped, or only its children are cloned to reach a
 * descendant that does have an update (`childLanes`). A state update deep
 * in the tree re-renders the path to it and the component itself, not
 * the whole app.
 *
 * Even a component that did run can bail out afterwards: if its hooks
 * produced the same state (`didReceiveUpdate` stayed false), the children
 * it just returned are dropped and the old ones are kept.
 *
 * This file is a model of ReactFiberBeginWork.js.
 */
import type { Context, MemoComponent as MemoType } from '../react/context.ts'
import { cloneChildFibers, mountChildFibers, reconcileChildFibers } from './child-fiber.ts'
import {
  checkDidReceiveUpdateFromContext,
  finishReadingContext,
  prepareToReadContext,
  propagateContextChange,
  pushProvider,
} from './context.ts'
import {
  ContextProvider,
  createFiberFromTypeAndProps,
  createWorkInProgress,
  Fragment,
  FunctionComponent,
  HostComponent,
  HostRoot,
  HostText,
  MemoComponent,
  PerformedWork,
  processRootUpdates,
  Ref,
  type Fiber,
  type RootUpdateQueue,
} from './fiber.ts'
import { bailoutHooks, renderWithHooks } from './hooks.ts'
import { includesSomeLane, NoLanes, type Lanes } from './lanes.ts'

let didReceiveUpdate = false

/** A hook produced a new value: this component's output may differ. */
export function markWorkInProgressReceivedUpdate(): void {
  didReceiveUpdate = true
}

export function beginWork(current: Fiber | null, workInProgress: Fiber, renderLanes: Lanes): Fiber | null {
  if (current !== null) {
    if (current.memoizedProps !== workInProgress.pendingProps) {
      didReceiveUpdate = true
    } else if (!includesSomeLane(current.lanes, renderLanes)) {
      // Nothing for this fiber in this render.
      didReceiveUpdate = false
      return attemptEarlyBailoutIfNoUpdate(current, workInProgress, renderLanes)
    } else {
      // Same props, but an update is pending: render it, and see whether the state really changed.
      didReceiveUpdate = false
    }
  } else {
    didReceiveUpdate = false
  }

  // Pending updates of this fiber are handled now.
  workInProgress.lanes = NoLanes

  switch (workInProgress.tag) {
    case FunctionComponent:
      return updateFunctionComponent(current, workInProgress, workInProgress.type, workInProgress.pendingProps, renderLanes)
    case HostRoot:
      return updateHostRoot(current!, workInProgress, renderLanes)
    case HostComponent:
      return updateHostComponent(current, workInProgress, renderLanes)
    case HostText:
      return null
    case Fragment:
      reconcileChildren(current, workInProgress, workInProgress.pendingProps, renderLanes)
      return workInProgress.child
    case ContextProvider:
      return updateContextProvider(current, workInProgress, renderLanes)
    case MemoComponent:
      return updateMemoComponent(current, workInProgress, workInProgress.type, workInProgress.pendingProps, renderLanes)
  }
}

function attemptEarlyBailoutIfNoUpdate(current: Fiber, workInProgress: Fiber, renderLanes: Lanes): Fiber | null {
  // The provider is skipped, but completeWork will pop it: push to match.
  if (workInProgress.tag === ContextProvider) {
    pushProvider(workInProgress.type, workInProgress.memoizedProps.value)
  }
  return bailoutOnAlreadyFinishedWork(current, workInProgress, renderLanes)
}

function bailoutOnAlreadyFinishedWork(current: Fiber | null, workInProgress: Fiber, renderLanes: Lanes): Fiber | null {
  if (!includesSomeLane(renderLanes, workInProgress.childLanes)) {
    // Nothing below either: skip the whole subtree. Its fibers stay as
    // they are, shared with the current tree.
    return null
  }
  // A descendant has work. Clone the children and keep going down.
  cloneChildFibers(current, workInProgress)
  return workInProgress.child
}

export function reconcileChildren(current: Fiber | null, workInProgress: Fiber, nextChildren: unknown, renderLanes: Lanes): void {
  workInProgress.child =
    current === null
      ? mountChildFibers(workInProgress, null, nextChildren, renderLanes)
      : reconcileChildFibers(workInProgress, current.child, nextChildren, renderLanes)
}

function updateFunctionComponent(
  current: Fiber | null,
  workInProgress: Fiber,
  Component: (props: any) => unknown,
  nextProps: any,
  renderLanes: Lanes,
): Fiber | null {
  prepareToReadContext(workInProgress, renderLanes)
  let nextChildren: unknown
  try {
    nextChildren = renderWithHooks(current, workInProgress, Component, nextProps, renderLanes)
  } finally {
    finishReadingContext()
  }
  if (current !== null && !didReceiveUpdate && !checkDidReceiveUpdateFromContext()) {
    // It ran, but its state came out the same: keep the old children.
    bailoutHooks(current, workInProgress, renderLanes)
    return bailoutOnAlreadyFinishedWork(current, workInProgress, renderLanes)
  }
  workInProgress.flags |= PerformedWork
  reconcileChildren(current, workInProgress, nextChildren, renderLanes)
  return workInProgress.child
}

function updateHostRoot(current: Fiber, workInProgress: Fiber, renderLanes: Lanes): Fiber | null {
  const { element, skipped } = processRootUpdates(workInProgress.updateQueue as RootUpdateQueue, renderLanes)
  workInProgress.lanes = skipped
  const prevElement = current.memoizedState.element
  workInProgress.memoizedState = { element }
  if (element === prevElement) return bailoutOnAlreadyFinishedWork(current, workInProgress, renderLanes)
  reconcileChildren(current, workInProgress, element, renderLanes)
  return workInProgress.child
}

function updateHostComponent(current: Fiber | null, workInProgress: Fiber, renderLanes: Lanes): Fiber | null {
  markRef(current, workInProgress)
  reconcileChildren(current, workInProgress, workInProgress.pendingProps.children, renderLanes)
  return workInProgress.child
}

/** A ref that is new, changed or removed is (re)attached in the commit. */
function markRef(current: Fiber | null, workInProgress: Fiber): void {
  const ref = workInProgress.ref
  if (ref === null) {
    if (current !== null && current.ref !== null) workInProgress.flags |= Ref
  } else if (current === null || current.ref !== ref) {
    workInProgress.flags |= Ref
  }
}

function updateContextProvider(current: Fiber | null, workInProgress: Fiber, renderLanes: Lanes): Fiber | null {
  const context: Context<unknown> = workInProgress.type
  const newProps = workInProgress.pendingProps
  const newValue = newProps.value
  pushProvider(context, newValue)
  if (current !== null) {
    const oldProps = current.memoizedProps
    if (Object.is(oldProps.value, newValue)) {
      // Same value and same children: nothing below needs this render.
      if (oldProps.children === newProps.children) {
        return bailoutOnAlreadyFinishedWork(current, workInProgress, renderLanes)
      }
    } else {
      // Find the consumers and schedule them, even below a memo.
      propagateContextChange(workInProgress, context, renderLanes)
    }
  }
  reconcileChildren(current, workInProgress, newProps.children, renderLanes)
  return workInProgress.child
}

function shallowEqual(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  if (Object.is(a, b)) return true
  const keysA = Object.keys(a)
  if (keysA.length !== Object.keys(b).length) return false
  return keysA.every((key) => Object.prototype.hasOwnProperty.call(b, key) && Object.is(a[key], b[key]))
}

/**
 * memo(Component) is a fiber of its own, with the component as its only
 * child. The memo fiber compares props and, if they are equal, bails out
 * so the child is never called. The child still re-renders for its own
 * state updates and context changes: those mark the child's lanes, and
 * the bailout descends to it through `childLanes`.
 */
function updateMemoComponent(
  current: Fiber | null,
  workInProgress: Fiber,
  memoType: MemoType<any>,
  nextProps: any,
  renderLanes: Lanes,
): Fiber | null {
  if (current === null) {
    const child = createFiberFromTypeAndProps(memoType.type, null, nextProps, renderLanes)
    child.ref = workInProgress.ref
    child.return = workInProgress
    workInProgress.child = child
    return child
  }
  const currentChild = current.child!
  if (!includesSomeLane(current.lanes, renderLanes)) {
    const compare = memoType.compare ?? shallowEqual
    if (compare(currentChild.memoizedProps, nextProps) && current.ref === workInProgress.ref) {
      return bailoutOnAlreadyFinishedWork(current, workInProgress, renderLanes)
    }
  }
  workInProgress.flags |= PerformedWork
  const newChild = createWorkInProgress(currentChild, nextProps)
  newChild.ref = workInProgress.ref
  newChild.return = workInProgress
  workInProgress.child = newChild
  return newChild
}
