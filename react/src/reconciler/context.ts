/**
 * Context in the reconciler: a value stack, dependencies, propagation.
 *
 * Providers push, completions pop. The render walks the tree depth-first,
 * so the stack always holds exactly the providers above the fiber being
 * rendered, and `context._currentValue` is the nearest one's value:
 *
 *   <Theme value="dark">          begin: push 'dark'     _currentValue = 'dark'
 *     <Theme value="light">       begin: push 'light'    _currentValue = 'light'
 *       <Button />                reads 'light'
 *                                 complete: pop          _currentValue = 'dark'
 *     <Button />                  reads 'dark'
 *
 * Reading records a dependency on the fiber. When a provider's value
 * changes (Object.is), the provider walks its subtree, finds the fibers
 * that depend on that context and gives them the render lanes, as if they
 * had a state update. So a consumer re-renders even below a `memo` that
 * bailed out.
 *
 * This model propagates eagerly, at the provider. Current React does the
 * same walk lazily, at the first bailout below the provider, which skips
 * it when everything re-renders anyway.
 */
import type { ContextLike } from '../react/shared-internals.ts'
import { ContextProvider, type ContextDependency, type Fiber } from './fiber.ts'
import { includesSomeLane, mergeLanes, type Lanes } from './lanes.ts'

const valueStack: unknown[] = []

export function pushProvider<T>(context: ContextLike<T>, nextValue: T): void {
  valueStack.push(context._currentValue)
  context._currentValue = nextValue
}

export function popProvider<T>(context: ContextLike<T>): void {
  context._currentValue = valueStack.pop() as T
}

let currentlyRenderingFiber: Fiber | null = null
let lastContextDependency: ContextDependency | null = null
let didReceiveUpdateFromContext = false

/** Starts a fresh dependency list for a component about to render. */
export function prepareToReadContext(workInProgress: Fiber, renderLanes: Lanes): void {
  currentlyRenderingFiber = workInProgress
  lastContextDependency = null
  didReceiveUpdateFromContext = false
  const dependencies = workInProgress.dependencies
  if (dependencies !== null && dependencies.firstContext !== null) {
    // A provider above marked this fiber: it must not bail out.
    if (includesSomeLane(dependencies.lanes, renderLanes)) didReceiveUpdateFromContext = true
    dependencies.firstContext = null
  }
}

/** Set by prepareToReadContext: a context this component reads has changed. */
export function checkDidReceiveUpdateFromContext(): boolean {
  return didReceiveUpdateFromContext
}

export function finishReadingContext(): void {
  currentlyRenderingFiber = null
  lastContextDependency = null
}

export function readContext<T>(context: ContextLike<T>): T {
  const value = context._currentValue
  if (currentlyRenderingFiber === null) {
    throw new Error('Context can only be read while React is rendering.')
  }
  const item: ContextDependency = { context, memoizedValue: value, next: null }
  if (lastContextDependency === null) {
    currentlyRenderingFiber.dependencies = { lanes: 0, firstContext: item }
  } else {
    lastContextDependency.next = item
  }
  lastContextDependency = item
  return value
}

/** Schedules every fiber below `workInProgress` that read `context`. */
export function propagateContextChange(workInProgress: Fiber, context: ContextLike<unknown>, renderLanes: Lanes): void {
  let fiber = workInProgress.child
  if (fiber !== null) fiber.return = workInProgress
  while (fiber !== null) {
    let nextFiber: Fiber | null = fiber.child
    const list = fiber.dependencies
    if (list !== null) {
      for (let dep = list.firstContext; dep !== null; dep = dep.next) {
        if (dep.context === context) {
          fiber.lanes = mergeLanes(fiber.lanes, renderLanes)
          if (fiber.alternate !== null) fiber.alternate.lanes = mergeLanes(fiber.alternate.lanes, renderLanes)
          scheduleContextWorkOnParentPath(fiber.return, renderLanes, workInProgress)
          list.lanes = mergeLanes(list.lanes, renderLanes)
          break
        }
      }
    } else if (fiber.tag === ContextProvider && fiber.type === workInProgress.type) {
      nextFiber = null // a nested provider of the same context shadows this one
    }

    if (nextFiber !== null) {
      nextFiber.return = fiber
    } else {
      // No child: go to the next sibling, climbing up as needed.
      nextFiber = fiber
      while (nextFiber !== null) {
        if (nextFiber === workInProgress) {
          nextFiber = null
          break
        }
        const sibling: Fiber | null = nextFiber.sibling
        if (sibling !== null) {
          sibling.return = nextFiber.return
          nextFiber = sibling
          break
        }
        nextFiber = nextFiber.return
      }
    }
    fiber = nextFiber
  }
}

/** Marks `childLanes` up to the provider so the render does not skip the path down. */
function scheduleContextWorkOnParentPath(parent: Fiber | null, renderLanes: Lanes, propagationRoot: Fiber): void {
  let node = parent
  while (node !== null) {
    node.childLanes = mergeLanes(node.childLanes, renderLanes)
    if (node.alternate !== null) node.alternate.childLanes = mergeLanes(node.alternate.childLanes, renderLanes)
    if (node === propagationRoot) break
    node = node.return
  }
}

/** After an interrupted or failed render: pops what the abandoned fibers pushed. */
export function unwindContext(fromFiber: Fiber | null): void {
  for (let fiber = fromFiber; fiber !== null; fiber = fiber.return) {
    if (fiber.tag === ContextProvider) popProvider(fiber.type)
  }
}
