/**
 * The commit: apply a finished tree to the host, in one go.
 *
 *   mutation  deletions (remove nodes, layout cleanups, detach refs),
 *             insertions and moves (Placement), prop and text updates
 *   ── root.current = finishedWork ──  the new tree is now the current one
 *   layout    useLayoutEffect, attach refs        same task: before the browser paints
 *   passive   useEffect cleanups, then useEffect  later, in a scheduler task
 *
 * Unlike the render, the commit cannot be interrupted: the screen would
 * show half an update. It is fast because the render already found what
 * changed: every phase walks only subtrees whose `subtreeFlags` say they
 * hold something for that phase.
 *
 * Children are handled before their parents, so a parent's layout effect
 * sees its children's nodes in place and their refs attached.
 *
 * This file is a model of ReactFiberCommitWork.js (and its helpers).
 */
import {
  FunctionComponent,
  HostComponent,
  HostRoot,
  HostText,
  LayoutMask,
  MemoComponent,
  MutationMask,
  Passive,
  PassiveMask,
  Placement,
  Ref,
  Update,
  type Fiber,
  type FiberRoot,
} from './fiber.ts'
import {
  HookHasEffect,
  HookLayout,
  HookPassive,
  type Effect,
  type FunctionComponentUpdateQueue,
} from './hooks.ts'

/** Errors thrown by effects and refs. The work loop reports them after the commit. */
let commitErrors: unknown[] = []

export function takeCommitErrors(): unknown[] {
  const errors = commitErrors
  commitErrors = []
  return errors
}

function safely(fn: () => void): void {
  try {
    fn()
  } catch (error) {
    commitErrors.push(error)
  }
}

function isComponent(fiber: Fiber): boolean {
  return fiber.tag === FunctionComponent || fiber.tag === MemoComponent
}

// ─── Effects lists ───────────────────────────────────────────────────────

function forEachEffect(fiber: Fiber, flags: number, fn: (effect: Effect) => void): void {
  const queue = fiber.updateQueue as FunctionComponentUpdateQueue | null
  const lastEffect = queue?.lastEffect ?? null
  if (lastEffect === null) return
  const first = lastEffect.next
  let effect = first
  do {
    if ((effect.tag & flags) === flags) fn(effect)
    effect = effect.next
  } while (effect !== first)
}

function commitHookEffectListUnmount(flags: number, fiber: Fiber): void {
  forEachEffect(fiber, flags, (effect) => {
    const destroy = effect.inst.destroy
    if (destroy !== undefined) {
      effect.inst.destroy = undefined
      safely(destroy)
    }
  })
}

function commitHookEffectListMount(flags: number, fiber: Fiber): void {
  forEachEffect(fiber, flags, (effect) => {
    safely(() => {
      effect.inst.destroy = effect.create()
    })
  })
}

// ─── Refs ────────────────────────────────────────────────────────────────

function commitAttachRef(fiber: Fiber, root: FiberRoot): void {
  const ref = fiber.ref
  if (ref === null) return
  const instance = root.host.getPublicInstance(fiber.stateNode)
  if (typeof ref === 'function') {
    // React 19: a callback ref may return a cleanup, called on detach.
    safely(() => {
      const cleanup = ref(instance)
      fiber.refCleanup = typeof cleanup === 'function' ? cleanup : null
    })
  } else {
    ref.current = instance
  }
}

function safelyDetachRef(fiber: Fiber): void {
  const ref = fiber.ref
  const refCleanup = fiber.refCleanup
  if (ref === null) return
  if (typeof refCleanup === 'function') {
    fiber.refCleanup = null
    if (fiber.alternate !== null) fiber.alternate.refCleanup = null
    safely(refCleanup)
  } else if (typeof ref === 'function') {
    safely(() => ref(null))
  } else {
    ref.current = null
  }
}

// ─── Mutation ────────────────────────────────────────────────────────────

export function commitMutationEffects(root: FiberRoot, finishedWork: Fiber): void {
  commitMutationEffectsOnFiber(finishedWork, root)
}

function recursivelyTraverseMutationEffects(root: FiberRoot, parentFiber: Fiber): void {
  // Deletions first: a node may be removed from where another moves to.
  const deletions = parentFiber.deletions
  if (deletions !== null) {
    for (const childToDelete of deletions) commitDeletionEffects(root, parentFiber, childToDelete)
  }
  if (parentFiber.subtreeFlags & MutationMask) {
    let child = parentFiber.child
    while (child !== null) {
      commitMutationEffectsOnFiber(child, root)
      child = child.sibling
    }
  }
}

function commitMutationEffectsOnFiber(finishedWork: Fiber, root: FiberRoot): void {
  const current = finishedWork.alternate
  const flags = finishedWork.flags
  recursivelyTraverseMutationEffects(root, finishedWork)
  commitReconciliationEffects(finishedWork, root)

  switch (finishedWork.tag) {
    case FunctionComponent:
    case MemoComponent:
      // Layout cleanups of effects about to run again.
      if (flags & Update) commitHookEffectListUnmount(HookLayout | HookHasEffect, finishedWork)
      break
    case HostComponent:
      if (flags & Ref && current !== null) safelyDetachRef(current)
      if (flags & Update && current !== null) {
        root.host.commitUpdate(finishedWork.stateNode, finishedWork.type, current.memoizedProps, finishedWork.memoizedProps, finishedWork)
      }
      break
    case HostText:
      if (flags & Update && current !== null) {
        root.host.commitTextUpdate(finishedWork.stateNode, current.memoizedProps, finishedWork.memoizedProps)
      }
      break
  }
}

function commitReconciliationEffects(finishedWork: Fiber, root: FiberRoot): void {
  if (finishedWork.flags & Placement) {
    commitPlacement(finishedWork, root)
    finishedWork.flags &= ~Placement
  }
}

function isHostParent(fiber: Fiber): boolean {
  return fiber.tag === HostComponent || fiber.tag === HostRoot
}

/** The host node that holds `fiber`'s nodes: the nearest host component above, or the container. */
function getHostParent(fiber: Fiber): unknown {
  return findHostParentFrom(fiber.return)
}

function findHostParentFrom(fiber: Fiber | null): unknown {
  let parent = fiber
  while (parent !== null) {
    if (parent.tag === HostComponent) return parent.stateNode
    if (parent.tag === HostRoot) return (parent.stateNode as FiberRoot).containerInfo
    parent = parent.return
  }
  throw new Error('Expected to find a host parent.')
}

/**
 * The host node to insert before: the next host node to the right in the
 * tree that is already in place. It may be a cousin (the first node of a
 * sibling component), and nodes that are being placed themselves do not
 * count, since they are not in their final position yet.
 */
function getHostSibling(fiber: Fiber): unknown {
  let node: Fiber = fiber
  siblings: while (true) {
    while (node.sibling === null) {
      if (node.return === null || isHostParent(node.return)) return null
      node = node.return
    }
    node.sibling.return = node.return
    node = node.sibling
    while (node.tag !== HostComponent && node.tag !== HostText) {
      // A component or fragment: look inside it, unless it is moving too.
      if (node.flags & Placement) continue siblings
      if (node.child === null) continue siblings
      node.child.return = node
      node = node.child
    }
    if (!(node.flags & Placement)) return node.stateNode
  }
}

function commitPlacement(finishedWork: Fiber, root: FiberRoot): void {
  const parent = getHostParent(finishedWork)
  const before = getHostSibling(finishedWork)
  insertOrAppendPlacementNode(finishedWork, before, parent, root)
}

/** A component has no node: place each of the top host nodes it rendered. */
function insertOrAppendPlacementNode(node: Fiber, before: unknown, parent: unknown, root: FiberRoot): void {
  if (node.tag === HostComponent || node.tag === HostText) {
    if (before !== null) root.host.insertBefore(parent, node.stateNode, before)
    else root.host.appendChild(parent, node.stateNode)
    return
  }
  let child = node.child
  while (child !== null) {
    insertOrAppendPlacementNode(child, before, parent, root)
    child = child.sibling
  }
}

/** Deleted subtrees wait here for the passive phase: their useEffect cleanups. */
let pendingPassiveDeletions: Fiber[] = []

function commitDeletionEffects(root: FiberRoot, returnFiber: Fiber, deletedFiber: Fiber): void {
  const hostParent = findHostParentFrom(returnFiber)
  commitDeletionEffectsOnFiber(root, hostParent, deletedFiber)
  pendingPassiveDeletions.push(deletedFiber)
}

/**
 * Only the topmost host nodes of a deleted subtree are removed from the
 * host: their descendants go with them. Every fiber is still visited, to
 * run layout cleanups and detach refs.
 */
function commitDeletionEffectsOnFiber(root: FiberRoot, hostParent: unknown, deletedFiber: Fiber): void {
  switch (deletedFiber.tag) {
    case HostComponent:
      safelyDetachRef(deletedFiber)
    // falls through
    case HostText:
      recursivelyTraverseDeletionEffects(root, null, deletedFiber)
      if (hostParent !== null) root.host.removeChild(hostParent, deletedFiber.stateNode)
      return
    case FunctionComponent:
    case MemoComponent:
      commitHookEffectListUnmount(HookLayout, deletedFiber)
      recursivelyTraverseDeletionEffects(root, hostParent, deletedFiber)
      return
    default:
      recursivelyTraverseDeletionEffects(root, hostParent, deletedFiber)
  }
}

function recursivelyTraverseDeletionEffects(root: FiberRoot, hostParent: unknown, parent: Fiber): void {
  let child = parent.child
  while (child !== null) {
    commitDeletionEffectsOnFiber(root, hostParent, child)
    child = child.sibling
  }
}

// ─── Layout ──────────────────────────────────────────────────────────────

export function commitLayoutEffects(finishedWork: Fiber, root: FiberRoot): void {
  commitLayoutEffectOnFiber(finishedWork, root)
}

function commitLayoutEffectOnFiber(finishedWork: Fiber, root: FiberRoot): void {
  if (finishedWork.subtreeFlags & LayoutMask) {
    let child = finishedWork.child
    while (child !== null) {
      commitLayoutEffectOnFiber(child, root)
      child = child.sibling
    }
  }
  const flags = finishedWork.flags
  if (isComponent(finishedWork)) {
    if (flags & Update) commitHookEffectListMount(HookLayout | HookHasEffect, finishedWork)
  } else if (finishedWork.tag === HostComponent) {
    if (flags & Ref) commitAttachRef(finishedWork, root)
  }
}

// ─── Passive ─────────────────────────────────────────────────────────────

/** All cleanups (deleted subtrees first) run before any new effect. */
export function commitPassiveUnmountEffects(finishedWork: Fiber): void {
  const deletions = pendingPassiveDeletions
  pendingPassiveDeletions = []
  for (const deleted of deletions) commitPassiveUnmountInsideDeletedTree(deleted)
  commitPassiveUnmountOnFiber(finishedWork)
}

function commitPassiveUnmountInsideDeletedTree(fiber: Fiber): void {
  if (isComponent(fiber)) commitHookEffectListUnmount(HookPassive, fiber)
  let child = fiber.child
  while (child !== null) {
    commitPassiveUnmountInsideDeletedTree(child)
    child = child.sibling
  }
  // Fully gone: cut the links so the old subtree can be garbage collected.
  fiber.return = null
  if (fiber.alternate !== null) fiber.alternate.return = null
}

function commitPassiveUnmountOnFiber(finishedWork: Fiber): void {
  if (finishedWork.subtreeFlags & PassiveMask) {
    let child = finishedWork.child
    while (child !== null) {
      commitPassiveUnmountOnFiber(child)
      child = child.sibling
    }
  }
  if (isComponent(finishedWork) && finishedWork.flags & Passive) {
    commitHookEffectListUnmount(HookPassive | HookHasEffect, finishedWork)
  }
}

export function commitPassiveMountEffects(finishedWork: Fiber): void {
  if (finishedWork.subtreeFlags & PassiveMask) {
    let child = finishedWork.child
    while (child !== null) {
      commitPassiveMountEffects(child)
      child = child.sibling
    }
  }
  if (isComponent(finishedWork) && finishedWork.flags & Passive) {
    commitHookEffectListMount(HookPassive | HookHasEffect, finishedWork)
  }
}

export function hasPendingPassiveDeletions(): boolean {
  return pendingPassiveDeletions.length > 0
}
