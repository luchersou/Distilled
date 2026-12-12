/**
 * Child reconciliation: turning a component's new children (elements) into
 * fibers, reusing the old fibers wherever possible.
 *
 * Reuse is everything: a reused fiber keeps its state and its host node.
 * The rule is simple and fast: same position (or same key) and same type
 * means "the same thing, updated". Anything else is deleted and created
 * from scratch. A full tree diff would be O(n³); this is O(n).
 *
 * A list is reconciled in two passes:
 *
 *   old:  a  b  c  d                new:  a  b  d  c  e
 *         ▲  ▲  ✗                         ▲  ▲  ✗
 *   1. walk both in step while keys match (a, b): the common case, a list
 *      that only changed at the end or not at all
 *   2. put the remaining old fibers in a map by key {c, d}, then look up
 *      each remaining new child (d, c, e): found → reused, missing → created.
 *      Whatever is left in the map is deleted.
 *
 * Moves: `lastPlacedIndex` is the old index of the rightmost reused fiber
 * so far. A reused fiber whose old index is smaller had been to the left
 * of something that now precedes it, so it must move (Placement). Above,
 * d (old 3) stays and c (old 2 < 3) moves: one DOM operation. The scheme
 * favors moving items toward the end; moving the last item to the front
 * moves every other item instead.
 *
 * During a first mount nothing is tracked: the parent's whole subtree is
 * new and gets inserted at once, so no child needs its own Placement.
 *
 * This file is a model of ReactChildFiber.js.
 */
import { REACT_ELEMENT_TYPE, REACT_FRAGMENT_TYPE, type ReactElement } from '../react/element.ts'
import {
  ChildDeletion,
  createFiberFromElement,
  createFiberFromFragment,
  createFiberFromText,
  createWorkInProgress,
  Fragment,
  HostText,
  Placement,
  type Fiber,
} from './fiber.ts'
import type { Lanes } from './lanes.ts'

function isIterable(value: unknown): value is Iterable<unknown> {
  return (
    Array.isArray(value) ||
    (typeof value === 'object' && value !== null && typeof (value as any)[Symbol.iterator] === 'function')
  )
}

function isText(value: unknown): value is string | number | bigint {
  return (typeof value === 'string' && value !== '') || typeof value === 'number' || typeof value === 'bigint'
}

function isElement(value: unknown): value is ReactElement {
  return typeof value === 'object' && value !== null && (value as any).$$typeof === REACT_ELEMENT_TYPE
}

function throwOnInvalidObjectType(newChild: object): never {
  const shape = Object.prototype.toString.call(newChild) === '[object Object]'
    ? `object with keys {${Object.keys(newChild).join(', ')}}`
    : String(newChild)
  throw new Error(
    `Objects are not valid as a React child (found: ${shape}). ` +
      'If you meant to render a collection of children, use an array instead.',
  )
}

/** React 19: `ref` is a prop. The fiber keeps it to attach it in the commit. */
function coerceRef(fiber: Fiber, element: ReactElement): void {
  fiber.ref = element.props.ref ?? null
}

function createChildReconciler(shouldTrackSideEffects: boolean) {
  function deleteChild(returnFiber: Fiber, childToDelete: Fiber): void {
    if (!shouldTrackSideEffects) return
    // The fiber is gone from the new tree, so the parent remembers it: the
    // commit has to remove its host nodes and run its cleanups.
    if (returnFiber.deletions === null) {
      returnFiber.deletions = [childToDelete]
      returnFiber.flags |= ChildDeletion
    } else {
      returnFiber.deletions.push(childToDelete)
    }
  }

  function deleteRemainingChildren(returnFiber: Fiber, currentFirstChild: Fiber | null): null {
    let child = currentFirstChild
    while (child !== null) {
      deleteChild(returnFiber, child)
      child = child.sibling
    }
    return null
  }

  function mapRemainingChildren(currentFirstChild: Fiber): Map<string | number, Fiber> {
    // Keyed children by key, the rest by position.
    const existing = new Map<string | number, Fiber>()
    let child: Fiber | null = currentFirstChild
    while (child !== null) {
      existing.set(child.key !== null ? child.key : child.index, child)
      child = child.sibling
    }
    return existing
  }

  /** Reuses a fiber (its alternate, really) with new props. State and host node come along. */
  function useFiber(fiber: Fiber, pendingProps: unknown): Fiber {
    const clone = createWorkInProgress(fiber, pendingProps)
    clone.index = 0
    clone.sibling = null
    return clone
  }

  function placeChild(newFiber: Fiber, lastPlacedIndex: number, newIndex: number): number {
    newFiber.index = newIndex
    if (!shouldTrackSideEffects) return lastPlacedIndex
    const current = newFiber.alternate
    if (current !== null) {
      const oldIndex = current.index
      if (oldIndex < lastPlacedIndex) {
        newFiber.flags |= Placement // a move
        return lastPlacedIndex
      }
      return oldIndex // stays where it is
    }
    newFiber.flags |= Placement // an insertion
    return lastPlacedIndex
  }

  function placeSingleChild(newFiber: Fiber): Fiber {
    if (shouldTrackSideEffects && newFiber.alternate === null) newFiber.flags |= Placement
    return newFiber
  }

  function updateTextNode(returnFiber: Fiber, current: Fiber | null, text: string, lanes: Lanes): Fiber {
    if (current === null || current.tag !== HostText) {
      const created = createFiberFromText(text, lanes)
      created.return = returnFiber
      return created
    }
    const existing = useFiber(current, text)
    existing.return = returnFiber
    return existing
  }

  function updateElement(returnFiber: Fiber, current: Fiber | null, element: ReactElement, lanes: Lanes): Fiber {
    if ((element.type as unknown) === REACT_FRAGMENT_TYPE) {
      return updateFragment(returnFiber, current, element.props.children, lanes, element.key)
    }
    if (current !== null && current.type === element.type) {
      const existing = useFiber(current, element.props)
      coerceRef(existing, element)
      existing.return = returnFiber
      return existing
    }
    const created = createFiberFromElement(element, lanes)
    coerceRef(created, element)
    created.return = returnFiber
    return created
  }

  function updateFragment(
    returnFiber: Fiber,
    current: Fiber | null,
    fragment: unknown,
    lanes: Lanes,
    key: string | null,
  ): Fiber {
    if (current === null || current.tag !== Fragment) {
      const created = createFiberFromFragment(fragment, lanes, key)
      created.return = returnFiber
      return created
    }
    const existing = useFiber(current, fragment)
    existing.return = returnFiber
    return existing
  }

  function createChild(returnFiber: Fiber, newChild: unknown, lanes: Lanes): Fiber | null {
    if (isText(newChild)) {
      const created = createFiberFromText('' + newChild, lanes)
      created.return = returnFiber
      return created
    }
    if (isElement(newChild)) {
      if ((newChild.type as unknown) === REACT_FRAGMENT_TYPE) {
        const created = createFiberFromFragment(newChild.props.children, lanes, newChild.key)
        created.return = returnFiber
        return created
      }
      const created = createFiberFromElement(newChild, lanes)
      coerceRef(created, newChild)
      created.return = returnFiber
      return created
    }
    if (isIterable(newChild)) {
      // A nested array is an implicit fragment.
      const created = createFiberFromFragment(newChild, lanes, null)
      created.return = returnFiber
      return created
    }
    if (typeof newChild === 'object' && newChild !== null) throwOnInvalidObjectType(newChild)
    return null // null, undefined, booleans, '' and functions render nothing
  }

  /** Pass 1: the new child at the old fiber's position. `null` means "keys differ: stop". */
  function updateSlot(returnFiber: Fiber, oldFiber: Fiber | null, newChild: unknown, lanes: Lanes): Fiber | null {
    const key = oldFiber !== null ? oldFiber.key : null
    if (isText(newChild)) {
      // Text has no key: it can only take the place of an unkeyed fiber.
      return key !== null ? null : updateTextNode(returnFiber, oldFiber, '' + newChild, lanes)
    }
    if (isElement(newChild)) {
      return newChild.key === key ? updateElement(returnFiber, oldFiber, newChild, lanes) : null
    }
    if (isIterable(newChild)) {
      return key !== null ? null : updateFragment(returnFiber, oldFiber, newChild, lanes, null)
    }
    if (typeof newChild === 'object' && newChild !== null) throwOnInvalidObjectType(newChild)
    return null
  }

  /** Pass 2: the new child, matched by key (or position) among the remaining old fibers. */
  function updateFromMap(
    existingChildren: Map<string | number, Fiber>,
    returnFiber: Fiber,
    newIdx: number,
    newChild: unknown,
    lanes: Lanes,
  ): Fiber | null {
    if (isText(newChild)) {
      return updateTextNode(returnFiber, existingChildren.get(newIdx) ?? null, '' + newChild, lanes)
    }
    if (isElement(newChild)) {
      const matched = existingChildren.get(newChild.key !== null ? newChild.key : newIdx) ?? null
      return updateElement(returnFiber, matched, newChild, lanes)
    }
    if (isIterable(newChild)) {
      return updateFragment(returnFiber, existingChildren.get(newIdx) ?? null, newChild, lanes, null)
    }
    if (typeof newChild === 'object' && newChild !== null) throwOnInvalidObjectType(newChild)
    return null
  }

  function reconcileChildrenArray(
    returnFiber: Fiber,
    currentFirstChild: Fiber | null,
    newChildren: unknown[],
    lanes: Lanes,
  ): Fiber | null {
    let resultingFirstChild: Fiber | null = null
    let previousNewFiber: Fiber | null = null
    let oldFiber = currentFirstChild
    let lastPlacedIndex = 0
    let newIdx = 0
    let nextOldFiber: Fiber | null = null

    const append = (fiber: Fiber) => {
      if (previousNewFiber === null) resultingFirstChild = fiber
      else previousNewFiber.sibling = fiber
      previousNewFiber = fiber
    }

    // Pass 1: in step, while the keys line up.
    for (; oldFiber !== null && newIdx < newChildren.length; newIdx++) {
      if (oldFiber.index > newIdx) {
        // The old list had a hole here (a null child): this slot is new.
        nextOldFiber = oldFiber
        oldFiber = null
      } else {
        nextOldFiber = oldFiber.sibling
      }
      const newFiber = updateSlot(returnFiber, oldFiber, newChildren[newIdx], lanes)
      if (newFiber === null) {
        if (oldFiber === null) oldFiber = nextOldFiber
        break
      }
      // Same key, different type: the old fiber was not reused.
      if (oldFiber !== null && newFiber.alternate === null) deleteChild(returnFiber, oldFiber)
      lastPlacedIndex = placeChild(newFiber, lastPlacedIndex, newIdx)
      append(newFiber)
      oldFiber = nextOldFiber
    }

    if (newIdx === newChildren.length) {
      // The new list ended: the rest of the old one goes.
      deleteRemainingChildren(returnFiber, oldFiber)
      return resultingFirstChild
    }

    if (oldFiber === null) {
      // The old list ended: the rest of the new one is inserted.
      for (; newIdx < newChildren.length; newIdx++) {
        const newFiber = createChild(returnFiber, newChildren[newIdx], lanes)
        if (newFiber === null) continue
        lastPlacedIndex = placeChild(newFiber, lastPlacedIndex, newIdx)
        append(newFiber)
      }
      return resultingFirstChild
    }

    // Pass 2: by key.
    const existingChildren = mapRemainingChildren(oldFiber)
    for (; newIdx < newChildren.length; newIdx++) {
      const newFiber = updateFromMap(existingChildren, returnFiber, newIdx, newChildren[newIdx], lanes)
      if (newFiber === null) continue
      if (shouldTrackSideEffects && newFiber.alternate !== null) {
        // Reused: it must not be deleted below.
        existingChildren.delete(newFiber.key !== null ? newFiber.key : newIdx)
      }
      lastPlacedIndex = placeChild(newFiber, lastPlacedIndex, newIdx)
      append(newFiber)
    }
    if (shouldTrackSideEffects) existingChildren.forEach((child) => deleteChild(returnFiber, child))
    return resultingFirstChild
  }

  function reconcileSingleTextNode(
    returnFiber: Fiber,
    currentFirstChild: Fiber | null,
    textContent: string,
    lanes: Lanes,
  ): Fiber {
    if (currentFirstChild !== null && currentFirstChild.tag === HostText) {
      deleteRemainingChildren(returnFiber, currentFirstChild.sibling)
      const existing = useFiber(currentFirstChild, textContent)
      existing.return = returnFiber
      return existing
    }
    deleteRemainingChildren(returnFiber, currentFirstChild)
    const created = createFiberFromText(textContent, lanes)
    created.return = returnFiber
    return created
  }

  function reconcileSingleElement(
    returnFiber: Fiber,
    currentFirstChild: Fiber | null,
    element: ReactElement,
    lanes: Lanes,
  ): Fiber {
    const isFragment = (element.type as unknown) === REACT_FRAGMENT_TYPE
    let child = currentFirstChild
    // Look for an old fiber with the same key; only that one can be reused.
    while (child !== null) {
      if (child.key === element.key) {
        if (isFragment ? child.tag === Fragment : child.type === element.type) {
          deleteRemainingChildren(returnFiber, child.sibling)
          const existing = useFiber(child, isFragment ? element.props.children : element.props)
          if (!isFragment) coerceRef(existing, element)
          existing.return = returnFiber
          return existing
        }
        // Same key, other type: nothing can match any more.
        deleteRemainingChildren(returnFiber, child)
        break
      }
      deleteChild(returnFiber, child)
      child = child.sibling
    }
    const created = isFragment
      ? createFiberFromFragment(element.props.children, lanes, element.key)
      : createFiberFromElement(element, lanes)
    if (!isFragment) coerceRef(created, element)
    created.return = returnFiber
    return created
  }

  /** Returns the first new child fiber, with its siblings linked. */
  return function reconcileChildFibers(
    returnFiber: Fiber,
    currentFirstChild: Fiber | null,
    newChild: unknown,
    lanes: Lanes,
  ): Fiber | null {
    // `<>{items}</>` at the top is the same as `{items}`.
    if (isElement(newChild) && (newChild.type as unknown) === REACT_FRAGMENT_TYPE && newChild.key === null) {
      newChild = newChild.props.children
    }
    if (isElement(newChild)) {
      return placeSingleChild(reconcileSingleElement(returnFiber, currentFirstChild, newChild, lanes))
    }
    if (isIterable(newChild) && typeof newChild !== 'string') {
      return reconcileChildrenArray(returnFiber, currentFirstChild, Array.from(newChild), lanes)
    }
    if (isText(newChild)) {
      return placeSingleChild(reconcileSingleTextNode(returnFiber, currentFirstChild, '' + newChild, lanes))
    }
    if (typeof newChild === 'object' && newChild !== null) throwOnInvalidObjectType(newChild)
    return deleteRemainingChildren(returnFiber, currentFirstChild)
  }
}

/** For updates: records placements and deletions. */
export const reconcileChildFibers = createChildReconciler(true)
/** For a subtree mounting for the first time: no effects, its root is placed as a whole. */
export const mountChildFibers = createChildReconciler(false)

/**
 * A bailed-out fiber whose subtree still has work: its children are copied
 * as they are (work-in-progress versions of the current ones) so the
 * render can descend to the fibers that do have updates.
 */
export function cloneChildFibers(current: Fiber | null, workInProgress: Fiber): void {
  if (workInProgress.child === null) return
  let currentChild = workInProgress.child
  let newChild = createWorkInProgress(currentChild, currentChild.pendingProps)
  workInProgress.child = newChild
  newChild.return = workInProgress
  while (currentChild.sibling !== null) {
    currentChild = currentChild.sibling
    newChild = newChild.sibling = createWorkInProgress(currentChild, currentChild.pendingProps)
    newChild.return = workInProgress
  }
  newChild.sibling = null
}
